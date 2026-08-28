"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  applyBlueprint,
  getApplyStatus,
  listSequences,
  type ApplyStatus,
  type BlueprintStep,
  type SequenceMeta,
} from "@/lib/api";

interface Props {
  plateId: string;
  /** Returns the chain of steps captured from the current panel state.
   *  Return null when there's nothing to apply yet (e.g. no points, no text). */
  capture: () => BlueprintStep[] | null;
  /** Display label for the button — e.g. "Run Search on all frames". */
  label: string;
  /** Project to scope listSequences + applyBlueprint to. Without this the
   *  same sequence stem in another project (e.g. "sample" in Default and
   *  in /your-project/) leaks plates into the apply. */
  projectId?: string | null;
}

/**
 * Embedded in every mode panel. Detects whether the current plate is part of a
 * sequence; if so, renders an "Apply to all N frames" button that replays the
 * panel's current params across the sequence via /sequences/{id}/apply.
 */
export default function SequenceApply({ plateId, capture, label, projectId }: Props) {
  const [seq, setSeq] = useState<SequenceMeta | null>(null);
  const [applyId, setApplyId] = useState<string | null>(null);
  const [status, setStatus] = useState<ApplyStatus | null>(null);
  const pollRef = useRef<number | null>(null);

  // Look up sibling frames for this plate (if any). Scoped to projectId
  // so a same-stem sequence in another project doesn't leak its frames
  // into the count + the apply request below.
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
    if (!applyId) return;
    const tick = async () => {
      try {
        const s = await getApplyStatus(applyId);
        setStatus(s);
        if (s.pending + s.running === 0) {
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch {
        /* retry next tick */
      }
    };
    tick();
    pollRef.current = window.setInterval(tick, 1500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [applyId]);

  if (!seq || seq.n_frames < 2) return null;

  const onApply = async () => {
    const bp = capture();
    if (!bp || bp.length === 0) {
      toast.error("Nothing to apply", {
        description: "Run the op on this frame first, then click Apply.",
      });
      return;
    }
    try {
      const a = await applyBlueprint(seq.id, bp, undefined, projectId ?? undefined);
      setApplyId(a.id);
      setStatus(null);
      toast.success(`Applying to ${seq.n_frames} frames`, {
        description: `Sequence ${seq.id} · ${bp.map((s) => s.op).join(" → ")}`,
      });
    } catch (e) {
      toast.error("Apply failed", { description: (e as Error).message });
    }
  };

  const inProgress = status && status.pending + status.running > 0;
  const done = status && !inProgress;

  return (
    <div className="rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
      <div className="mb-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-emerald-300/80">
        <span>Sequence · {seq.id}</span>
        <span className="text-emerald-500/60">{seq.n_frames} frames</span>
      </div>
      <button
        onClick={onApply}
        disabled={Boolean(inProgress)}
        className="w-full rounded-md border border-emerald-700/60 bg-emerald-900/30 px-2 py-1.5 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {inProgress ? "Applying…" : label}
      </button>
      {status && (
        <div className="mt-1.5">
          <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-emerald-500 transition-[width]"
              style={{
                width: `${Math.round(((status.succeeded + status.failed) / status.total) * 100)}%`,
              }}
            />
          </div>
          <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
            <span className="text-emerald-400">✓ {status.succeeded}/{status.total}</span>
            {status.failed > 0 && <span className="text-red-400">✗ {status.failed}</span>}
            {done && <span className="text-emerald-400">done</span>}
          </div>
        </div>
      )}
      {done && status && status.succeeded > 0 && (
        <p className="mt-1.5 font-mono text-[10px] leading-snug text-zinc-500">
          Scrub the player to see each frame&apos;s result.
        </p>
      )}
    </div>
  );
}
