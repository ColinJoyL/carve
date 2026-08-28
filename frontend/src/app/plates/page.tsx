"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import BatchResults from "@/components/BatchResults";
import RecentBatches from "@/components/RecentBatches";
import Section from "@/components/ui/Section";
import Tip from "@/components/ui/Tip";
import { confirmAction } from "@/lib/confirm";
import {
  batchZipUrl,
  createBatch,
  deletePlate,
  deleteSequence,
  getBatchStatus,
  listPlates,
  listSequences,
  plateUrl,
  type BatchKind,
  type BatchStatus,
  type PlateMeta,
  type SequenceMeta,
} from "@/lib/api";

interface BatchOp {
  id: string;
  kind: BatchKind;
  label: string;
}

const OPS: BatchOp[] = [
  { id: "auto", kind: "auto", label: "Run Auto multi-ID on selected" },
  { id: "search", kind: "search", label: "Run Search (text prompt) on selected" },
  { id: "matte_birefnet", kind: "matte_birefnet", label: "Run BiRefNet matte on selected" },
];

export default function PlatesLibraryPage() {
  const [plates, setPlates] = useState<PlateMeta[]>([]);
  const [sequences, setSequences] = useState<SequenceMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchOp, setBatchOp] = useState<BatchOp>(OPS[0]);
  const [searchText, setSearchText] = useState("person");
  const [batch, setBatch] = useState<BatchStatus | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const refresh = async () => {
    try {
      const [{ plates }, { sequences }] = await Promise.all([listPlates(), listSequences()]);
      setPlates(plates);
      setSequences(sequences);
    } catch (e) {
      toast.error("Failed to load plate library", { description: (e as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (cancelled) return;
      await refresh();
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Plates that aren't in any sequence — "stills"
  const stills = useMemo(() => {
    const seqIds = new Set<string>();
    for (const s of sequences) for (const p of s.plates) seqIds.add(p.id);
    return plates.filter((p) => !seqIds.has(p.id));
  }, [plates, sequences]);

  // Poll batch status while it's running
  useEffect(() => {
    if (!batchId) return;
    const tick = async () => {
      try {
        const s = await getBatchStatus(batchId);
        setBatch(s);
        if (s.pending + s.running === 0) {
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch {
        /* tunnel hiccup; retry next tick */
      }
    };
    tick();
    pollRef.current = window.setInterval(tick, 1500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [batchId]);

  const toggleSelect = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const selectAll = () => setSelected(new Set(plates.map((p) => p.id)));
  const selectNone = () => setSelected(new Set());

  const onRunBatch = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one plate");
      return;
    }
    try {
      const params: Record<string, unknown> = {};
      if (batchOp.kind === "search") {
        if (!searchText.trim()) {
          toast.error("Search needs a text prompt");
          return;
        }
        params.text = searchText.trim();
      }
      const b = await createBatch([...selected], batchOp.kind, params);
      setBatchId(b.id);
      setBatch(null);
      toast.success(`Batch ${batchOp.kind} on ${selected.size} plates`, {
        description: "Jobs queue on the GPU; this can take a while.",
      });
    } catch (e) {
      toast.error("Batch submit failed", { description: (e as Error).message });
    }
  };

  const onDelete = async (plateId: string) => {
    try {
      await deletePlate(plateId);
      setPlates((cur) => cur.filter((p) => p.id !== plateId));
      setSelected((cur) => {
        const next = new Set(cur);
        next.delete(plateId);
        return next;
      });
    } catch (e) {
      toast.error("Delete failed", { description: (e as Error).message });
    }
  };

  if (loading) {
    return (
      <main className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">
        Loading library…
      </main>
    );
  }

  // First-run empty state: no plates, no sequences. Without this the user
  // lands on a near-blank "Stills · 0 / No standalone plates" page with no
  // hint that they should go upload something.
  if (plates.length === 0 && sequences.length === 0) {
    return (
      <main className="flex flex-1 items-center justify-center p-6">
        <div className="flex max-w-md flex-col items-center gap-4 text-center">
          <div
            aria-hidden
            className="flex h-16 w-16 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900/60"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className="text-zinc-500">
              <path
                d="M3 7h4l2-3h6l2 3h4v12H3z M12 11a4 4 0 100 8 4 4 0 000-8z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2 className="text-base font-semibold text-zinc-100">No plates yet</h2>
          <p className="text-[12.5px] leading-relaxed text-zinc-400">
            Upload a single image to land in the editor, or upload a numbered
            frame sequence (e.g. <span className="font-mono text-zinc-300">shot_0001.exr</span>)
            to get a sequence row with per-frame batch ops.
          </p>
          <Link
            href="/"
            className="rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-4 py-2 text-[12.5px] font-semibold text-emerald-950 hover:from-emerald-300 hover:to-emerald-400"
          >
            Upload plates →
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col">
      {/* Soft pointer to the new project-based UX. Doesn't redirect — we
          want existing bookmarks and the e2e suite to keep working — but
          makes the canonical home discoverable. */}
      <div className="flex items-center justify-between border-b border-amber-900/40 bg-amber-950/20 px-4 py-1.5 text-[11px]">
        <span className="text-amber-200/80">
          This page is the legacy flat library. The canonical home is now{" "}
          <Link href="/projects" className="underline hover:text-amber-100">
            Projects
          </Link>
          .
        </span>
        <Link
          href="/projects/default"
          className="rounded border border-amber-700/60 bg-amber-900/30 px-2 py-0.5 text-[10.5px] font-medium text-amber-200 hover:border-amber-500"
        >
          Open Default project →
        </Link>
      </div>
      <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div className="flex items-center gap-3">
          <Link href="/" className="text-sm font-semibold text-zinc-100 hover:text-emerald-400">
            Carve
          </Link>
          <span className="text-zinc-700">/</span>
          <span className="text-[13px] text-zinc-300">
            {plates.length} plates · {sequences.length} sequences
          </span>
        </div>
        <Link
          href="/"
          className="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 text-[12px] text-zinc-200 hover:border-zinc-600"
        >
          + Upload more
        </Link>
      </header>

      <div className="grid flex-1 grid-cols-[1fr_320px] gap-0 overflow-hidden">
        <section className="overflow-y-auto p-4">
          {sequences.length > 0 && (
            <Section title="Sequences">
              <div className="flex flex-col gap-2">
                {sequences.map((s) => (
                  <div
                    key={s.id}
                    className="group flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 transition-colors hover:border-zinc-600"
                  >
                    <Link
                      href={`/sequences/${encodeURIComponent(s.id)}`}
                      className="flex flex-1 items-center gap-3"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={plateUrl(s.plates[0].id)}
                        alt={s.id}
                        crossOrigin="anonymous"
                        className="h-14 w-24 rounded border border-zinc-800 bg-zinc-950 object-cover"
                      />
                      <div className="flex-1">
                        <div className="text-[13px] font-medium text-zinc-100">{s.id}</div>
                        <div className="text-[11px] text-zinc-500">
                          {s.n_frames} frames · {s.first_frame}–{s.last_frame}
                        </div>
                      </div>
                      <span className="text-[11px] text-zinc-500 group-hover:text-zinc-300">▸ open</span>
                    </Link>
                    <Tip label={`Delete sequence (${s.n_frames} plates)`} side="left">
                      <button
                        onClick={async () => {
                          if (!(await confirmAction({
                            title: `Delete sequence "${s.id}"?`,
                            message: `This removes all ${s.n_frames} frames.`,
                            destructive: true,
                          }))) return;
                          try {
                            const res = await deleteSequence(s.id);
                            toast.success(`Deleted sequence ${s.id}`, {
                              description: `${res.deleted.length} plates removed`,
                            });
                            setSequences((cur) => cur.filter((x) => x.id !== s.id));
                            setPlates((cur) => cur.filter((p) => !res.deleted.includes(p.id)));
                            setSelected((cur) => {
                              const next = new Set(cur);
                              for (const id of res.deleted) next.delete(id);
                              return next;
                            });
                          } catch (e) {
                            toast.error("Delete failed", { description: (e as Error).message });
                          }
                        }}
                        className="flex h-7 w-7 items-center justify-center rounded text-zinc-600 transition-colors hover:bg-red-950/40 hover:text-red-300"
                        aria-label={`delete sequence ${s.id}`}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                          <path d="M3 4h10M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M4 4l1 9a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1l1-9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </Tip>
                  </div>
                ))}
              </div>
            </Section>
          )}

          <div className="mt-6">
            <Section
              title={`Stills · ${stills.length}`}
              right={
                <div className="flex gap-2 text-[10px] uppercase tracking-wider text-zinc-500">
                  <button onClick={selectAll} className="hover:text-zinc-200">all</button>
                  <button onClick={selectNone} className="hover:text-zinc-200">none</button>
                </div>
              }
            >
              {stills.length === 0 ? (
                <p className="text-[11px] text-zinc-500">No standalone plates.</p>
              ) : (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2">
                  {stills.map((p) => {
                    const isSel = selected.has(p.id);
                    return (
                      <div
                        key={p.id}
                        className={`group relative overflow-hidden rounded-lg border bg-zinc-950 transition-all ${
                          isSel
                            ? "border-emerald-500 ring-1 ring-emerald-500/40"
                            : "border-zinc-800 hover:border-zinc-600"
                        }`}
                      >
                        <button
                          onClick={() => toggleSelect(p.id)}
                          className="block w-full"
                          aria-label={`select ${p.filename}`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={plateUrl(p.id)}
                            alt={p.filename}
                            crossOrigin="anonymous"
                            className="aspect-video w-full object-cover"
                          />
                        </button>
                        <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                          <Link
                            href={`/p/${p.id}`}
                            className="truncate text-[11px] text-zinc-300 hover:text-emerald-400"
                            title={p.filename}
                          >
                            {p.filename}
                          </Link>
                          <Tip label="Delete" side="left">
                            <button
                              onClick={() => onDelete(p.id)}
                              className="flex h-5 w-5 items-center justify-center rounded text-zinc-600 hover:bg-red-950/40 hover:text-red-300"
                              aria-label={`delete ${p.filename}`}
                            >
                              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                                <path d="M3 3 9 9M9 3 3 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                              </svg>
                            </button>
                          </Tip>
                        </div>
                        <span className="absolute right-1.5 top-1.5 rounded bg-zinc-950/80 px-1 font-mono text-[9px] text-zinc-200 backdrop-blur">
                          {p.width}×{p.height}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Section>
          </div>
        </section>

        <aside className="overflow-y-auto border-l border-zinc-800 bg-zinc-950/80 p-4">
          <Section title={`Batch · ${selected.size} selected`}>
            <div className="flex flex-col gap-1.5">
              {OPS.map((op) => {
                const active = batchOp.id === op.id;
                return (
                  <button
                    key={op.id}
                    onClick={() => setBatchOp(op)}
                    className={`rounded-md border px-2.5 py-1.5 text-left text-[11.5px] transition-all ${
                      active
                        ? "border-emerald-500/60 bg-emerald-950/30 text-emerald-100"
                        : "border-zinc-800 bg-zinc-900/40 text-zinc-300 hover:border-zinc-600"
                    }`}
                  >
                    {op.label}
                  </button>
                );
              })}
            </div>

            {batchOp.kind === "search" && (
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="e.g. person, car, the man on the left"
                className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none"
              />
            )}

            <button
              onClick={onRunBatch}
              disabled={selected.size === 0 || Boolean(batch && batch.pending + batch.running > 0)}
              className="rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 py-2 text-[12.5px] font-semibold text-emerald-950 transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500"
            >
              Run on {selected.size} {selected.size === 1 ? "plate" : "plates"}
            </button>
          </Section>

          {batch && (
            <div className="mt-4">
              <Section title="Progress">
                <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-2 text-[11.5px]">
                  <div className="flex justify-between text-zinc-300">
                    <span>{batch.succeeded + batch.failed} / {batch.total}</span>
                    <span>{batch.kind}</span>
                  </div>
                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full bg-emerald-500 transition-[width]"
                      style={{
                        width: `${Math.round(((batch.succeeded + batch.failed) / batch.total) * 100)}%`,
                      }}
                    />
                  </div>
                  <div className="mt-1.5 flex gap-3 font-mono text-[10px] text-zinc-500">
                    <span className="text-emerald-400">✓ {batch.succeeded}</span>
                    <span className="text-amber-400">⟳ {batch.running}</span>
                    <span className="text-zinc-400">… {batch.pending}</span>
                    {batch.failed > 0 && <span className="text-red-400">✗ {batch.failed}</span>}
                  </div>
                </div>

                {batch.pending + batch.running === 0 && batchId && (
                  <a
                    href={batchZipUrl(batchId)}
                    download
                    className="mt-2 flex h-9 items-center justify-center rounded-md border border-emerald-700/60 bg-emerald-900/30 text-[12px] font-medium text-emerald-200 hover:border-emerald-500 hover:bg-emerald-900/50"
                  >
                    Download all (zip)
                  </a>
                )}

                <BatchResults status={batch} />
              </Section>
            </div>
          )}

          <RecentBatches
            onResume={(s) => {
              setBatchId(s.id);
              setBatch(s);
            }}
          />
        </aside>
      </div>
    </main>
  );
}
