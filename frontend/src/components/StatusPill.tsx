import type { JobStatus } from "@/lib/api";

const colors: Record<JobStatus | "idle", string> = {
  idle: "bg-zinc-800 text-zinc-400",
  pending: "bg-yellow-900/40 text-yellow-300",
  running: "bg-blue-900/40 text-blue-300 animate-pulse",
  succeeded: "bg-emerald-900/40 text-emerald-300",
  failed: "bg-red-900/40 text-red-300",
};

export default function StatusPill({ status }: { status?: JobStatus | null }) {
  const s = status ?? "idle";
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${colors[s]}`}>
      {s}
    </span>
  );
}
