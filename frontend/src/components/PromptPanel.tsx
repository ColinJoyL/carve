"use client";

import { useEffect } from "react";
import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import SequenceTrack from "@/components/SequenceTrack";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SequenceApply from "@/components/SequenceApply";
import StatusPill from "@/components/StatusPill";
import Tip from "@/components/ui/Tip";
import { createPromptJob, jobFileUrl, type PromptResult } from "@/lib/api";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";
import { useJobSubmit } from "@/lib/useJobSubmit";

interface Props {
  plateId: string;
  projectId?: string | null;
}

export default function PromptPanel({ plateId, projectId }: Props) {
  const promptJobId = useCarveStore((s) => s.promptJobId);
  const setPromptJobId = useCarveStore((s) => s.setPromptJobId);
  const points = useCarveStore((s) => s.points);
  const setPoints = useCarveStore((s) => s.setPoints);
  const selectedCandidate = useCarveStore((s) => s.selectedCandidate);
  const setSelectedCandidate = useCarveStore((s) => s.setSelectedCandidate);
  const setMatteSource = useCarveStore((s) => s.setMatteSource);
  const setMode = useCarveStore((s) => s.setMode);

  const { data: job, error } = useJob<PromptResult>(promptJobId);
  const { submit, submitting } = useJobSubmit();

  useEffect(() => {
    if (points.length === 0) {
      setPromptJobId(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const { job, error: submitError } = await submit(
        createPromptJob({ plate_id: plateId, points, multimask: true }),
      );
      if (cancelled) return;
      if (job) setPromptJobId(job.id);
      else toast.error("Prompt job failed", { description: submitError?.message ?? "Submit failed" });
    })();
    return () => {
      cancelled = true;
    };
  }, [points, plateId, setPromptJobId, submit]);

  useEffect(() => {
    if (job?.status === "succeeded" && job.result) {
      setSelectedCandidate(job.result.best_index);
    }
  }, [job, setSelectedCandidate]);

  const result = job?.status === "succeeded" ? job.result : null;
  const busy = job && (job.status === "pending" || job.status === "running");

  // Look up the active candidate's filename from the backend's response
  // rather than constructing `cand_<idx>.png` by hand. Defensive against
  // stale selectedCandidate values from store + against backend filename
  // changes. Falls back to result.best to keep Send-to-Matte working even
  // if the index drifts.
  const activeCandidate = result?.candidates.find((c) => c.index === selectedCandidate);
  const activeMaskFile = activeCandidate?.file ?? result?.best ?? null;
  const activeMaskUrl =
    result && promptJobId && activeMaskFile
      ? jobFileUrl(promptJobId, activeMaskFile)
      : null;

  const pos = points.filter((p) => p.label === 1).length;
  const neg = points.filter((p) => p.label === 0).length;

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Prompt</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Click to select. Add clicks to refine.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {points.length === 0 && !busy && (
        <EmptyHint title="Click the source to place a point">
          One click is usually enough. Add more clicks to refine — <span className="text-zinc-200">shift-click</span>{" "}
          marks an area to exclude. Best when you know exactly what to select.
        </EmptyHint>
      )}

      {/* Inline how-to. Compact and visual instead of the prose card. */}
      <div className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 py-2 text-[11.5px] text-zinc-300">
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1.5">
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_4px_rgba(52,211,153,0.6)]" />
          <span>click — include this area</span>
          <span className="font-mono text-[10px] text-zinc-500">left</span>

          <span className="inline-block h-2 w-2 rounded-full bg-red-500 shadow-[0_0_4px_rgba(239,68,68,0.6)]" />
          <span>click — exclude this area</span>
          <span className="rounded border border-zinc-700 bg-zinc-900 px-1 font-mono text-[10px] text-zinc-300">⇧</span>

          <span className="inline-block h-2 w-2 rounded-full bg-zinc-600" />
          <span>clear all points</span>
          <span className="rounded border border-zinc-700 bg-zinc-900 px-1 font-mono text-[10px] text-zinc-300">esc</span>
        </div>

        {points.length > 0 && (
          <div className="mt-2 flex items-center justify-between border-t border-zinc-800 pt-2">
            <div className="flex gap-1.5 font-mono text-[10.5px]">
              <span className="rounded bg-emerald-950/40 px-1.5 text-emerald-300">+{pos}</span>
              <span className="rounded bg-red-950/40 px-1.5 text-red-300">−{neg}</span>
            </div>
            <button
              onClick={() => setPoints([])}
              className="text-[10px] uppercase tracking-wider text-zinc-400 hover:text-zinc-100"
            >
              clear
            </button>
          </div>
        )}
      </div>

      {(busy || submitting) && (
        <JobProgress
          job={job}
          expectedSeconds={6}
          warmupLabel="Loading SAM 2 weights · ~15 s on a cold GPU"
          submitting={submitting}
        />
      )}

      {/* Track is the primary cross-frame action — SAM 2 follows the
          subject. Replay is the dumb-but-fast option for locked-off shots.
          Both end at one mask per frame, but Track works on moving subjects
          and Replay doesn't, so Track sits on top. */}
      {result && promptJobId && (
        <SequenceTrack
          plateId={plateId}
          projectId={projectId}
          sourceMaskUrl={activeMaskUrl}
          sourceNoun="candidate mask"
          missingSourceHint="Place prompt points first; the best candidate becomes the keyframe."
        />
      )}
      <details className="rounded-md border border-zinc-800 bg-zinc-900/30 [&>summary]:cursor-pointer">
        <summary className="flex items-center justify-between px-2 py-1.5 text-[10.5px] uppercase tracking-wider text-zinc-500 hover:text-zinc-300">
          <span>Replay points (locked-off shots)</span>
          <span className="font-mono text-[10px] text-zinc-600">▾</span>
        </summary>
        <div className="border-t border-zinc-800 p-2">
          <SequenceApply
            plateId={plateId}
            projectId={projectId}
            capture={() =>
              points.length === 0
                ? null
                : [{ op: "prompt", params: { points, multimask: true } }]
            }
            label={`Replay these points on every frame`}
          />
          <p className="mt-2 text-[10px] leading-snug text-zinc-500">
            Replays the same screen-space click coordinates on every frame.
            Works for static scenes; won&apos;t follow a moving subject. Use{" "}
            <span className="text-zinc-300">Track</span> above instead for
            moving shots.
          </p>
        </div>
      </details>

      {error && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">
          {error.message}
        </p>
      )}
      {job?.status === "failed" && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">
          {job.error}
        </p>
      )}

      {result && promptJobId && (
        <>
          <Section title="Candidates">
            <div className="grid grid-cols-3 gap-2">
              {result.candidates.map((c) => (
                <Tip key={c.index} label={`Candidate ${c.index} — score ${c.score.toFixed(3)}`} side="left">
                  <button
                    onClick={() => setSelectedCandidate(c.index)}
                    className={`group relative overflow-hidden rounded-lg border-2 bg-zinc-950 transition-all ${
                      selectedCandidate === c.index
                        ? "border-emerald-400 shadow-[0_0_0_1px_rgba(52,211,153,0.4)]"
                        : "border-zinc-800 hover:border-zinc-600"
                    }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={jobFileUrl(promptJobId, c.file)}
                      alt={`candidate ${c.index}`}
                      crossOrigin="anonymous"
                      className="aspect-square w-full object-contain transition-transform group-hover:scale-105"
                    />
                    {c.index === result.best_index && (
                      <span className="absolute left-1 top-1 rounded-sm bg-emerald-500/90 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-emerald-950">
                        best
                      </span>
                    )}
                    <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-zinc-950/95 to-transparent px-1.5 py-1 font-mono text-[10px]">
                      <span className="text-zinc-500">#{c.index}</span>
                      <span className="text-zinc-100">{c.score.toFixed(2)}</span>
                    </div>
                  </button>
                </Tip>
              ))}
            </div>
          </Section>

          {result.best && activeMaskUrl && (
            <Section title="Best mask">
              <div className="grid grid-cols-2 gap-2">
                <a
                  href={activeMaskUrl}
                  download
                  className="flex h-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
                >
                  Download PNG
                </a>
                <button
                  onClick={() => {
                    setMatteSource(
                      promptJobId,
                      selectedCandidate,
                      "prompt",
                      `prompt · cand ${selectedCandidate}`,
                      activeMaskUrl,
                    );
                    setMode("matte");
                    toast.success("Sent to Matte", {
                      description: `Candidate ${selectedCandidate} ready`,
                    });
                  }}
                  className="flex h-8 items-center justify-center rounded-md border border-emerald-700/60 bg-emerald-900/30 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
                >
                  Send to Matte →
                </button>
              </div>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
