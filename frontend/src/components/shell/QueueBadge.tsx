"use client";

import { useEffect, useState } from "react";

import { listJobQueue, type QueuedJob } from "@/lib/api";

/**
 * Live GPU queue badge for the TopBar. Polls /jobs/queue every 4 s and
 * renders a small "Queue · N" pill. Clicking opens a tiny popover with one
 * row per pending/running GPU job (kind, age, queue position) so a user
 * can see whose batch they're waiting on instead of guessing.
 *
 * When the queue is empty we render the pill as a "GPU idle" hint instead
 * of hiding it — having a stable affordance is more readable than a tile
 * that pops in and out of existence.
 */
export default function QueueBadge() {
  const [jobs, setJobs] = useState<QueuedJob[]>([]);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);

  // Force re-render every second so the "Xs ago" labels actually count up
  // between the 4s server polls. Cheap — just bumps a counter.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, []);
  // Touch tick so React keeps the deps lint happy; the value is unused
  // because the durations recompute from real timestamps below.
  void tick;

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const list = await listJobQueue();
        if (!cancelled) setJobs(list);
      } catch {
        // Network blip; keep the last good list rather than flashing empty.
      }
    };
    poll();
    const t = setInterval(poll, 4_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  // Close popover on outside-click — cheap, doesn't need a portal.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest("[data-queue-popover]")) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const total = jobs.length;
  const running = jobs.find((j) => j.status === "running") ?? null;
  const pending = jobs.filter((j) => j.status === "pending");

  return (
    <div data-queue-popover className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={total === 0 ? "GPU queue empty" : `GPU queue · ${total} jobs`}
        className={[
          "flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
          total === 0
            ? "border-zinc-800 bg-zinc-900/40 text-zinc-500 hover:text-zinc-300"
            : "border-emerald-700/60 bg-emerald-950/50 text-emerald-200 hover:border-emerald-500",
        ].join(" ")}
      >
        <span
          aria-hidden="true"
          className={[
            "inline-block h-1.5 w-1.5 rounded-full",
            total === 0
              ? "bg-zinc-600"
              : "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]",
          ].join(" ")}
        />
        {total === 0 ? "GPU idle" : `Queue · ${total}`}
      </button>

      {open && (
        <div className="absolute right-0 top-9 z-40 w-72 overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 shadow-lg shadow-black/40">
          <div className="border-b border-zinc-800 bg-zinc-900/80 px-3 py-2 text-[11px] uppercase tracking-wider text-zinc-400">
            GPU queue
            {total > 0 && (
              <span className="ml-2 text-zinc-500">
                · {running ? "1 running" : "—"}
                {pending.length > 0 ? ` · ${pending.length} pending` : ""}
              </span>
            )}
          </div>
          {total === 0 ? (
            <div className="px-3 py-4 text-[11px] text-zinc-500">
              No GPU jobs in flight. Submit one to see it here.
            </div>
          ) : (
            <ul className="max-h-72 overflow-y-auto">
              {jobs.map((j) => (
                <QueueRow key={j.id} job={j} />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function QueueRow({ job }: { job: QueuedJob }) {
  const now = Date.now() / 1000;
  const since = job.started_at ?? job.created_at ?? now;
  const ageS = Math.max(0, now - since);
  const ageLabel = ageS < 60 ? `${Math.round(ageS)}s` : `${Math.round(ageS / 60)}m`;
  const isRunning = job.status === "running";
  const pos = job.queue_position;
  const positionLabel = isRunning
    ? "Running"
    : pos == null
      ? "Pending"
      : pos === 1
        ? "Next up"
        : `#${pos} in line`;

  return (
    <li className="flex items-center justify-between gap-3 border-b border-zinc-900/80 px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={[
              "rounded px-1.5 py-0.5 text-[10px] font-medium",
              isRunning
                ? "bg-emerald-900/40 text-emerald-300"
                : "bg-zinc-900 text-zinc-400",
            ].join(" ")}
          >
            {job.kind}
          </span>
          <span className="truncate font-mono text-[10px] text-zinc-500">
            {job.id.slice(0, 8)}
          </span>
        </div>
        <div className="mt-0.5 text-[11px] text-zinc-400">{positionLabel}</div>
      </div>
      <div className="shrink-0 font-mono text-[10px] text-zinc-500">{ageLabel}</div>
    </li>
  );
}
