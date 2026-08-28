"use client";

import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SequenceApply from "@/components/SequenceApply";
import SequenceTrack from "@/components/SequenceTrack";
import StatusPill from "@/components/StatusPill";
import Tip from "@/components/ui/Tip";
import { createAutoJob, jobFileUrl, plateUrl, type AutoResult } from "@/lib/api";
import { distinctColor } from "@/lib/colors";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";
import { useJobSubmit } from "@/lib/useJobSubmit";

interface Props {
  plateId: string;
  projectId?: string | null;
}

export default function AutoPanel({ plateId, projectId }: Props) {
  const autoJobId = useCarveStore((s) => s.autoJobId);
  const setAutoJobId = useCarveStore((s) => s.setAutoJobId);
  const activeLayerId = useCarveStore((s) => s.activeLayerId);
  const setActiveLayerId = useCarveStore((s) => s.setActiveLayerId);
  const setMatteSource = useCarveStore((s) => s.setMatteSource);
  const setMode = useCarveStore((s) => s.setMode);

  const { data: job, error } = useJob<AutoResult>(autoJobId);
  const { submit, submitting } = useJobSubmit();

  const onRun = async () => {
    setActiveLayerId(null);
    const { job, error: submitError } = await submit(
      createAutoJob({ plate_id: plateId, max_masks: 30 }),
    );
    if (job) setAutoJobId(job.id);
    else toast.error("Auto job failed", { description: submitError?.message ?? "Submit failed" });
  };

  const result = job?.status === "succeeded" ? job.result : null;
  // Treat the in-flight submit as busy too, so the button shows feedback
  // immediately rather than waiting for the API + first poll round-trip.
  const busy = submitting || (job && (job.status === "pending" || job.status === "running"));

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Auto multi-ID</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            SAM2 finds every distinct region. Each gets a unique ID + alpha channel in the ObjectId EXR.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {!result && !busy && (
        <EmptyHint title="Find every distinct region">
          Run <span className="text-zinc-200">Auto</span> and SAM 2 will return one
          mask per recognisable object. Click a layer to refine, double-click to send
          it to Matte. Best when you don&apos;t know exactly what to select yet.
        </EmptyHint>
      )}

      <SequenceApply
        plateId={plateId}
        projectId={projectId}
        capture={() => [{ op: "auto", params: { max_masks: 30 } }]}
        label="Run Auto on every frame"
      />
      {result && (
        <p className="-mt-3 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 text-[10.5px] leading-snug text-zinc-400">
          Each frame is segmented independently — layer IDs aren&apos;t consistent
          across frames. Pick a layer below, then <span className="text-zinc-200">Track</span>{" "}
          to follow it through the sequence or <span className="text-zinc-200">Send to Matte</span>{" "}
          for soft alpha.
        </p>
      )}

      <Section title="Run">
        <Tip label="Run SAM2 auto-mask generation" shortcut="⌘ ↵" side="right">
          <button
            onClick={onRun}
            disabled={Boolean(busy)}
            className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 text-[13px] font-semibold text-emerald-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
          >
            <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-emerald-950 group-disabled:bg-zinc-600" />
            {submitting ? "Submitting…" : busy ? "Running…" : "Run auto-segment"}
          </button>
        </Tip>

        <JobProgress
          job={job}
          expectedSeconds={25}
          warmupLabel="Loading SAM 2 weights · ~15s on a cold GPU"
          submitting={submitting}
        />

        {busy && (
          <p className="rounded-md border border-amber-900/30 bg-amber-950/20 px-2 py-1.5 text-[11px] leading-relaxed text-amber-200/80">
            First run on a fresh plate runs the SAM2 encoder end-to-end — usually <span className="font-mono">15-25 s</span> on a 4K image.
          </p>
        )}
      </Section>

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

      {result && autoJobId && (
        <>
          <Section
            title={`Layers · ${result.n_masks}`}
            right={
              activeLayerId !== null && (
                <button
                  onClick={() => setActiveLayerId(null)}
                  className="text-[10px] uppercase tracking-wider text-emerald-400 hover:underline"
                >
                  show all
                </button>
              )
            }
          >
            <div className="grid grid-cols-3 gap-2 overflow-y-auto pr-1" style={{ maxHeight: "44vh" }}>
              {result.layers.map((layer) => {
                const isActive = activeLayerId === layer.id;
                const [r, g, b] = distinctColor(layer.id);
                const badgeStyle = {
                  backgroundColor: `rgb(${r} ${g} ${b})`,
                  color: r + g + b > 380 ? "#0a0a0a" : "#fff",
                };
                return (
                  <Tip
                    key={layer.id}
                    label={`Layer ${layer.id} — IoU ${layer.predicted_iou.toFixed(2)}, area ${layer.area.toLocaleString()}px²`}
                    side="left"
                  >
                    <button
                      onClick={() => setActiveLayerId(isActive ? null : layer.id)}
                      onDoubleClick={() => {
                        const idx = result.layers.findIndex((l) => l.id === layer.id);
                        if (idx < 0) return;
                        setActiveLayerId(layer.id);
                        setMatteSource(
                          autoJobId,
                          idx,
                          "auto",
                          `auto · layer ${layer.id}`,
                          jobFileUrl(autoJobId, layer.file),
                        );
                        setMode("matte");
                        toast.success("Sent to Matte", {
                          description: `Layer ${layer.id} ready`,
                        });
                      }}
                      className={`group relative aspect-square overflow-hidden rounded-md border bg-zinc-950 transition-all ${
                        isActive
                          ? "border-emerald-400 ring-1 ring-emerald-400/60"
                          : "border-zinc-800 hover:border-zinc-600"
                      }`}
                      aria-label={`layer ${layer.id}`}
                    >
                      {/* Plate thumbnail as context so the user can recognise the subject */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={plateUrl(plateId)}
                        alt=""
                        aria-hidden
                        crossOrigin="anonymous"
                        className="absolute inset-0 h-full w-full object-contain opacity-40"
                      />
                      {/* Mask painted on top — tinted with the layer's distinct colour */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={jobFileUrl(autoJobId, layer.file)}
                        alt={`layer ${layer.id}`}
                        crossOrigin="anonymous"
                        className="absolute inset-0 h-full w-full object-contain mix-blend-screen transition-transform group-hover:scale-105"
                        style={{ filter: `drop-shadow(0 0 1px rgb(${r} ${g} ${b}))` }}
                      />
                      <span
                        className="absolute left-1 top-1 rounded px-1.5 py-0.5 font-mono text-[11px] font-bold tracking-tight shadow-sm"
                        style={badgeStyle}
                      >
                        {layer.id}
                      </span>
                    </button>
                  </Tip>
                );
              })}
            </div>
          </Section>

          {activeLayerId !== null && (() => {
            const activeLayer = result.layers.find((l) => l.id === activeLayerId);
            const activeLayerUrl = activeLayer
              ? jobFileUrl(autoJobId, activeLayer.file)
              : null;
            return (
              <Section title={`Layer ${activeLayerId}`}>
                <div className="grid grid-cols-2 gap-2">
                  <a
                    href={activeLayerUrl ?? "#"}
                    download
                    className="flex h-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
                  >
                    Download PNG
                  </a>
                  <button
                    onClick={() => {
                      const idx = result.layers.findIndex((l) => l.id === activeLayerId);
                      if (idx < 0 || !activeLayer) return;
                      setMatteSource(
                        autoJobId,
                        idx,
                        "auto",
                        `auto · layer ${activeLayer.id}`,
                        jobFileUrl(autoJobId, activeLayer.file),
                      );
                      setMode("matte");
                      toast.success("Sent to Matte", { description: `Layer ${activeLayerId} ready` });
                    }}
                    className="flex h-8 items-center justify-center rounded-md border border-emerald-700/60 bg-emerald-900/30 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
                  >
                    Send to Matte →
                  </button>
                </div>
                <div className="mt-2">
                  <SequenceTrack
                    plateId={plateId}
                    projectId={projectId}
                    sourceMaskUrl={activeLayerUrl}
                    sourceNoun={`layer ${activeLayerId} mask`}
                    missingSourceHint="Pick a layer above first."
                  />
                </div>
              </Section>
            );
          })()}

          {result.exr && (
            <Section title="Export all">
              <a
                href={jobFileUrl(autoJobId, result.exr)}
                download
                className="group flex h-9 items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
              >
                <span className="flex items-center gap-2">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-zinc-400 group-hover:text-zinc-200">
                    <path d="M8 2v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                  </svg>
                  <span className="text-[12px] font-medium text-zinc-200">ObjectId EXR</span>
                </span>
                <span className="font-mono text-[10px] text-zinc-500 group-hover:text-zinc-400">
                  {result.n_masks} layers
                </span>
              </a>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
