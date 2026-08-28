"use client";

/**
 * Contextual "what do I do here" card shown at the top of an inspector
 * panel when there's no result yet. One per mode — keeps the empty state
 * informative rather than blank. Distinct from a toast (persistent, in
 * the workflow), distinct from the header description (one-liner), and
 * distinct from JobProgress (live job status).
 *
 * Visual: zinc surface with an emerald accent stripe, never a coloured
 * background — that's reserved for live status (amber=in-flight, red=
 * error, emerald=success).
 */
export default function EmptyHint({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <aside
      role="note"
      className="relative overflow-hidden rounded-md border border-zinc-800 bg-zinc-900/50 p-3"
    >
      <span aria-hidden className="absolute left-0 top-0 h-full w-0.5 bg-emerald-500/60" />
      <h4 className="text-[11px] font-medium text-zinc-200">{title}</h4>
      <div className="mt-1 text-[11px] leading-relaxed text-zinc-400">{children}</div>
    </aside>
  );
}
