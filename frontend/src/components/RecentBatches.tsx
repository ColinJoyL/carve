"use client";

import { useEffect, useState } from "react";

import Section from "@/components/ui/Section";
import {
  batchZipUrl,
  getBatchStatus,
  listBatches,
  type BatchInfo,
  type BatchStatus,
} from "@/lib/api";

interface Props {
  onResume?: (batch: BatchStatus) => void;
}

export default function RecentBatches({ onResume }: Props) {
  const [batches, setBatches] = useState<BatchInfo[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    listBatches(20)
      .then(({ batches }) => setBatches(batches))
      .catch(() => setBatches([]));
  }, []);

  if (!batches || batches.length === 0) return null;

  return (
    <div className="mt-4">
      <Section
        title={`Recent batches · ${batches.length}`}
        right={
          <button
            onClick={() => setOpen((o) => !o)}
            className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-zinc-200"
          >
            {open ? "hide" : "show"}
          </button>
        }
      >
        {open && (
          <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
            {batches.map((b) => (
              <RecentBatchRow key={b.id} batch={b} onResume={onResume} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

function RecentBatchRow({
  batch,
  onResume,
}: {
  batch: BatchInfo;
  onResume?: (b: BatchStatus) => void;
}) {
  const [status, setStatus] = useState<BatchStatus | null>(null);

  useEffect(() => {
    getBatchStatus(batch.id)
      .then(setStatus)
      .catch(() => {});
  }, [batch.id]);

  const when = new Date(batch.created_at * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5">
      <div className="flex-1">
        <div className="flex items-center gap-2 text-[11.5px]">
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            {batch.kind}
          </span>
          <span className="text-zinc-200">{batch.plate_ids.length} plates</span>
          <span className="text-zinc-600">·</span>
          <span className="text-zinc-500">{when}</span>
        </div>
        {status && (
          <div className="mt-0.5 flex gap-2 font-mono text-[9.5px] text-zinc-500">
            <span className="text-emerald-400">✓ {status.succeeded}</span>
            {status.running > 0 && <span className="text-amber-400">⟳ {status.running}</span>}
            {status.pending > 0 && <span>… {status.pending}</span>}
            {status.failed > 0 && <span className="text-red-400">✗ {status.failed}</span>}
          </div>
        )}
      </div>
      <div className="flex shrink-0 gap-1">
        {status && (
          <button
            onClick={() => onResume?.(status)}
            className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[10.5px] text-zinc-300 transition-colors hover:border-emerald-500 hover:text-emerald-200"
            disabled={!onResume}
          >
            view
          </button>
        )}
        <a
          href={batchZipUrl(batch.id)}
          download
          className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[10.5px] text-zinc-300 transition-colors hover:border-zinc-600"
        >
          zip
        </a>
      </div>
    </div>
  );
}
