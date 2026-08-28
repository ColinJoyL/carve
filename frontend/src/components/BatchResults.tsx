"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { jobFileUrl, listPlates, plateUrl, type PlateMeta } from "@/lib/api";

/**
 * Per-plate result thumbnails after a batch or apply run. The "primary"
 * output file shown depends on the kind of the LAST step the user cares about.
 */
const PRIMARY_FILE: Record<string, string> = {
  auto: "overlay.png",
  search: "overlay.png",
  matte: "alpha.png",
  matte_birefnet: "alpha.png",
  matte_pymatting: "alpha.png",
  matte_vitmatte: "alpha.png",
  prompt: "best.png",
};

interface BatchLikeStatus {
  id: string;
  kind: string;
  total: number;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  children: Array<{ job_id: string; plate_id: string; status: string }>;
}

interface Props {
  status: BatchLikeStatus;
}

export default function BatchResults({ status }: Props) {
  // Fetch plate metadata via TanStack so multiple BatchResults instances
  // share one cache entry. Each mount used to fire its own /plates request
  // (potentially thousands of rows) just to look up ~20 filenames; this
  // collapses to a single shared query with 60s staleTime.
  const { data: plates = {} } = useQuery<Record<string, PlateMeta>>({
    queryKey: ["plates", "by-id"],
    queryFn: async () => {
      const { plates: list } = await listPlates();
      const byId: Record<string, PlateMeta> = {};
      for (const p of list) byId[p.id] = p;
      return byId;
    },
    staleTime: 60_000,
    gcTime: 5 * 60_000,
  });

  const file = PRIMARY_FILE[status.kind] ?? "overlay.png";
  const done = status.children.filter((c) => c.status === "succeeded");

  if (done.length === 0) return null;

  return (
    <div className="mt-3 flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-500">
        <span>{done.length} preview{done.length === 1 ? "" : "s"}</span>
        <span className="text-zinc-600">click to open in editor</span>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        {done.map((c) => {
          const meta = plates[c.plate_id];
          const name = meta?.filename ?? c.plate_id.slice(0, 8);
          return (
            <Link
              key={c.job_id}
              href={`/p/${c.plate_id}`}
              className="group block overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 transition-all hover:border-emerald-500"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={jobFileUrl(c.job_id, file)}
                alt={name}
                crossOrigin="anonymous"
                className="aspect-video w-full object-contain bg-zinc-900"
                onError={(e) => {
                  // Some auto / search runs produce 0 detections → no overlay.png;
                  // fall back to the plate itself rather than show a broken icon.
                  const target = e.currentTarget;
                  if (!target.dataset.fallback) {
                    target.dataset.fallback = "1";
                    // Fall back to the plate itself rather than a /api route
                    // that doesn't exist in our Next deployment.
                    target.src = plateUrl(c.plate_id);
                  }
                }}
              />
              <div className="truncate px-1.5 py-1 text-[10px] text-zinc-300 group-hover:text-emerald-300">
                {name}
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
