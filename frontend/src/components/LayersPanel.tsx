"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import type { MaskPainterHandle } from "@/components/MaskPainter";
import StatusPill from "@/components/StatusPill";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SliderInput from "@/components/ui/SliderInput";
import Tip from "@/components/ui/Tip";
import {
  createLayersJob,
  createLayersVideoJob,
  jobFileUrl,
  plateUrl,
  type LayerInfo,
  type LayersMethod,
  type LayersResult,
  type LayersVideoResult,
} from "@/lib/api";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";
import { useJobSubmit } from "@/lib/useJobSubmit";

interface Props {
  plateId: string;
  projectId?: string | null;
  painterRef?: RefObject<MaskPainterHandle | null>;
  /** Ordered plate ids of the sequence in view — enables "Layers across clip". */
  sequencePlateIds?: string[];
  fps?: number;
}

// Method definitions do double duty as the novice quick-start presets and the
// pro method toggle — same three intents, friendly labels.
const METHODS: Array<{
  id: LayersMethod;
  label: string;
  blurb: string;
  needsSubject: boolean;
  icon: string;
}> = [
  {
    id: "depth",
    label: "Front · Mid · Back",
    blurb: "Slice the plate by depth into N layers",
    needsSubject: false,
    icon: "M2 5h12M2 8h12M2 11h12",
  },
  {
    id: "subject",
    label: "Subject + background",
    blurb: "Cut your selection out as its own layer",
    needsSubject: true,
    icon: "M8 2a3 3 0 100 6 3 3 0 000-6zM2.5 14a5.5 5.5 0 0111 0",
  },
  {
    id: "both",
    label: "Subject + depth",
    blurb: "Subject as a layer, the rest sliced by depth",
    needsSubject: true,
    icon: "M8 2a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM2 11h12M2 13.5h12",
  },
];

export default function LayersPanel({ plateId, sequencePlateIds, fps }: Props) {
  const layersJobId = useCarveStore((s) => s.layersJobId);
  const setLayersJobId = useCarveStore((s) => s.setLayersJobId);
  const layersViewUrl = useCarveStore((s) => s.layersViewUrl);
  const setLayersViewUrl = useCarveStore((s) => s.setLayersViewUrl);
  // The active Mattes selection (Auto/Prompt/Search/Matte) becomes the subject.
  const matteSourceJobId = useCarveStore((s) => s.matteSourceJobId);
  const matteSourceLayer = useCarveStore((s) => s.matteSourceLayer);
  const propagateJobId = useCarveStore((s) => s.propagateJobId);
  const setMode = useCarveStore((s) => s.setMode);

  const [method, setMethod] = useState<LayersMethod>("depth");
  const [nBands, setNBands] = useState(3);
  const [feather, setFeather] = useState(1.5);

  const isSequence = Boolean(sequencePlateIds && sequencePlateIds.length > 1);
  // Video job id lives in the store so the rendered clip survives tab switches.
  const vidJobId = useCarveStore((s) => s.layersVideoJobId);
  const setVidJobId = useCarveStore((s) => s.setLayersVideoJobId);

  const { data: job, error } = useJob<LayersResult>(layersJobId);
  const { data: vidJob } = useJob<LayersVideoResult>(vidJobId);
  const { submit, submitting } = useJobSubmit();

  const def = METHODS.find((m) => m.id === method)!;
  const needsSubject = def.needsSubject;
  const hasSubject = Boolean(matteSourceJobId);
  const result = job?.status === "succeeded" ? job.result : null;
  const busy = submitting || (job && (job.status === "pending" || job.status === "running"));
  const vidResult = vidJob?.status === "succeeded" ? vidJob.result : null;
  const vidBusy = vidJob && (vidJob.status === "pending" || vidJob.status === "running");

  // Show the front layer in the centre canvas once when a fresh result lands.
  const defaultedRef = useRef<string | null>(null);
  useEffect(() => {
    if (result && layersJobId && defaultedRef.current !== layersJobId) {
      defaultedRef.current = layersJobId;
      const front = result.layers[0];
      if (front) setLayersViewUrl(jobFileUrl(layersJobId, front.png));
    }
  }, [result, layersJobId, setLayersViewUrl]);

  const onRun = async () => {
    if (needsSubject && !hasSubject) {
      toast.error("Pick a subject first", {
        description: "In Mattes, select it with Auto / Prompt / Search — then come back.",
      });
      return;
    }
    const { job: created, error: e } = await submit(
      createLayersJob({
        plate_id: plateId,
        method,
        n_bands: nBands,
        feather,
        derive_from_job_id: needsSubject ? matteSourceJobId! : undefined,
        derive_mask_index: needsSubject ? matteSourceLayer : undefined,
      }),
    );
    if (created) setLayersJobId(created.id);
    else toast.error("Layers failed", { description: e?.message ?? "Submit failed" });
  };

  const onRunVideo = async () => {
    if (needsSubject && !propagateJobId) {
      toast.error("Track the subject first", {
        description: "Prompt → Track it across the clip, then extract subject layers here.",
      });
      return;
    }
    const { job: created, error: e } = await submit(
      createLayersVideoJob({
        plate_ids: sequencePlateIds!,
        method,
        n_bands: nBands,
        feather,
        fps: fps && fps > 0 ? fps : 24,
        derive_from_job_id: needsSubject ? propagateJobId! : undefined,
      }),
    );
    if (created) setVidJobId(created.id);
    else toast.error("Video layers failed", { description: e?.message ?? "Submit failed" });
  };

  const canvasLayer = layersViewUrl;
  const showInCanvas = (ly: LayerInfo | null) => {
    if (!ly || !layersJobId) return setLayersViewUrl(null);
    setLayersViewUrl(jobFileUrl(layersJobId, ly.png));
  };

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Layers</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Split a plate into comp-ready front→back passes — depth slices and/or
            your selected subject. Each layer downloads as RGBA PNG + premult EXR.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {!result && !busy && (
        <EmptyHint title="Break a plate into layers">
          Pick how to split it, then Run. <span className="text-zinc-200">Front · Mid · Back</span> needs
          nothing; <span className="text-zinc-200">Subject</span> uses a selection you made in Mattes.
          Layers come back ordered front→back, ready to stack in any compositor.
        </EmptyHint>
      )}

      <Section title="How to split">
        <div className="flex flex-col gap-1.5">
          {METHODS.map((m) => {
            const on = method === m.id;
            return (
              <button
                key={m.id}
                onClick={() => setMethod(m.id)}
                aria-pressed={on}
                data-testid={`layers-method-${m.id}`}
                className={`group flex items-center gap-2.5 rounded-lg border p-2.5 text-left transition-all ${
                  on
                    ? "border-teal-500/70 bg-teal-950/20 ring-1 ring-teal-500/40"
                    : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-600"
                }`}
              >
                <svg width="18" height="18" viewBox="0 0 16 16" fill="none"
                  className={on ? "text-teal-300" : "text-zinc-500"}>
                  <path d={m.icon} stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="flex flex-1 flex-col">
                  <span className={`text-[12.5px] font-semibold ${on ? "text-zinc-50" : "text-zinc-300"}`}>
                    {m.label}
                  </span>
                  <span className="text-[10px] leading-snug text-zinc-500">{m.blurb}</span>
                </span>
                <span className={`h-3.5 w-3.5 shrink-0 rounded-full border transition-colors ${
                  on ? "border-teal-400 bg-teal-400/90" : "border-zinc-600"
                }`}>
                  {on && <svg viewBox="0 0 16 16" className="text-teal-950"><path d="M4 8.5l2.5 2.5L12 5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      {/* Subject source — only when the method needs one. */}
      {needsSubject && (
        <Section title="Subject">
          {hasSubject ? (
            <p className="flex items-center gap-2 rounded-md border border-teal-700/40 bg-teal-950/15 px-2 py-1.5 text-[11px] text-teal-100">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-400 shadow-[0_0_4px_rgba(45,212,191,0.8)]" />
              Using your current selection as the subject layer.
            </p>
          ) : (
            <div className="rounded-md border border-amber-700/40 bg-amber-950/15 px-2 py-2 text-[11px] leading-snug text-amber-200/90">
              <p>
                Pick the subject first — Layers reuses a selection from the{" "}
                <span className="font-semibold">Mattes</span> tools.{" "}
                <span className="text-amber-200/70">Click once on the subject in Prompt</span>, then come back.
              </p>
              <button
                onClick={() => setMode("prompt")}
                data-testid="layers-goto-prompt"
                className="mt-2 flex h-7 w-full items-center justify-center gap-1 rounded-md border border-amber-600/60 bg-amber-900/40 text-[11px] font-medium text-amber-100 transition-colors hover:bg-amber-900/60"
              >
                Take me to Prompt →
              </button>
            </div>
          )}
        </Section>
      )}

      {/* Depth controls — for depth / both. */}
      {method !== "subject" && (
        <Section title="Depth slices">
          <SliderInput
            label="Layers"
            value={nBands}
            min={2}
            max={5}
            unit="bands"
            onChange={(v) => setNBands(Math.round(v))}
          />
          <p className="text-[10px] leading-snug text-zinc-500">
            Auto-placed at equal-depth steps (near → far). 3 gives you a clean
            Foreground / Mid / Background.
          </p>
        </Section>
      )}

      <Section title="Edges">
        <SliderInput label="Feather" value={feather} min={0} max={12} step={0.5} unit="px" onChange={setFeather} />
        <p className="text-[10px] leading-snug text-zinc-500">
          Softens layer boundaries so they hold together when stacked. 0 = hard edges.
        </p>
      </Section>

      <Section title="Run">
        <Tip label="Extract the layers" shortcut="⌘ ↵" side="right">
          <button
            onClick={onRun}
            data-testid="layers-run"
            disabled={Boolean(busy)}
            className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-teal-400 to-teal-500 px-3 text-[13px] font-semibold text-teal-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-teal-300 hover:to-teal-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
          >
            <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-teal-950 group-disabled:bg-zinc-600" />
            {submitting ? "Submitting…" : busy ? "Building layers…" : "Extract layers"}
          </button>
        </Tip>
        <JobProgress
          job={job}
          expectedSeconds={method === "subject" ? 3 : 6}
          warmupLabel="Loading depth weights · first run downloads & warms (~10–20s)"
          submitting={submitting}
        />
      </Section>

      {isSequence && (
        <Section
          title={`Layers across clip · ${sequencePlateIds!.length} frames`}
          right={vidResult ? (
            <button onClick={() => setVidJobId(null)} className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-red-400">
              Clear
            </button>
          ) : undefined}
        >
          <p className="text-[10.5px] leading-snug text-zinc-500">
            Run this split across the whole clip → one preview video + a float-EXR
            sequence per layer. Depth bands use one global range so they don&apos;t flicker.
          </p>
          {needsSubject && (
            propagateJobId ? (
              <p className="flex items-center gap-2 rounded-md border border-teal-700/30 bg-teal-950/10 px-2 py-1.5 text-[11px] text-teal-100">
                <span className="h-1.5 w-1.5 rounded-full bg-teal-400" />
                Subject is tracked — the subject layer follows it frame-to-frame.
              </p>
            ) : (
              <div className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 text-[10px] leading-snug text-zinc-500">
                <p>
                  A subject layer on video needs a track. In <span className="text-zinc-300">Prompt</span>,
                  click the subject and hit <span className="text-zinc-300">Track + matte</span> — then it follows across the clip.
                </p>
                <button
                  onClick={() => setMode("prompt")}
                  className="mt-1.5 flex h-6 w-full items-center justify-center rounded border border-zinc-700 text-[10px] font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                >
                  Go to Prompt →
                </button>
              </div>
            )
          )}
          <button
            onClick={onRunVideo}
            data-testid="layers-video-run"
            disabled={Boolean(vidBusy)}
            className="group relative flex h-9 w-full items-center justify-center rounded-md bg-gradient-to-b from-teal-400 to-teal-500 px-3 text-[13px] font-semibold text-teal-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-teal-300 hover:to-teal-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
          >
            <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-teal-950 group-disabled:bg-zinc-600" />
            {vidBusy ? "Rendering clip…" : "Extract layers across clip"}
          </button>
          <JobProgress
            job={vidJob}
            expectedSeconds={Math.max(10, Math.round(sequencePlateIds!.length * (method === "subject" ? 0.4 : 0.8)))}
            warmupLabel="Processing every frame — depth first, then each layer"
            submitting={false}
          />
          {vidJob?.status === "failed" && (
            <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{vidJob.error}</p>
          )}
          {vidResult && vidJobId && (
            <div className="flex flex-col gap-3">
              {vidResult.tracked && (
                <p className="rounded-md border border-teal-800/40 bg-teal-950/15 px-2 py-1 text-[10px] text-teal-200/80">
                  Subject tracked across all {vidResult.n_frames} frames.
                </p>
              )}
              {vidResult.layers.map((ly) => (
                <div key={ly.name} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-zinc-200">
                      <span className="mr-1 font-mono text-[9px] text-teal-300">{ly.order}</span>{ly.name}
                    </span>
                    <span className="font-mono text-[9px] text-zinc-500">{vidResult.n_frames}f · {vidResult.fps}fps</span>
                  </div>
                  {ly.video && (
                    // eslint-disable-next-line jsx-a11y/media-has-caption
                    <video src={jobFileUrl(vidJobId, ly.video)} controls loop muted crossOrigin="anonymous"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950" />
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    {ly.video && <DownloadBtn href={jobFileUrl(vidJobId, ly.video)} label="MP4" sub="preview" />}
                    <DownloadBtn href={jobFileUrl(vidJobId, ly.exr_zip)} label="EXR seq" sub="zip · premult" accent />
                  </div>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      {error && <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{error.message}</p>}
      {job?.status === "failed" && <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{job.error}</p>}

      {result && layersJobId && (
        <>
          <Section
            title={`${result.n_layers} layers · front → back`}
            right={
              <span className="flex items-center gap-2.5">
                {canvasLayer && (
                  <button onClick={() => showInCanvas(null)} className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-teal-300">
                    show plate
                  </button>
                )}
                <button
                  onClick={() => { setLayersViewUrl(null); setLayersJobId(null); }}
                  className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-red-400"
                >
                  Clear
                </button>
              </span>
            }
          >
            <div className="flex flex-col gap-2">
              {result.layers.map((ly) => {
                const url = jobFileUrl(layersJobId, ly.png);
                const inCanvas = canvasLayer === url;
                return (
                  <div
                    key={`${ly.order}-${ly.name}`}
                    className={`flex gap-2.5 rounded-lg border p-2 transition-colors ${
                      inCanvas ? "border-teal-500/50 bg-teal-950/15" : "border-zinc-800 bg-zinc-900/40"
                    }`}
                  >
                    {/* thumbnail on a checkerboard so transparency reads */}
                    <button
                      onClick={() => showInCanvas(ly)}
                      title="Show this layer in the canvas"
                      className="relative h-16 w-16 shrink-0 overflow-hidden rounded-md border border-zinc-800"
                      style={{
                        backgroundColor: "#18181b",
                        backgroundImage:
                          "linear-gradient(45deg,#27272a 25%,transparent 25%),linear-gradient(-45deg,#27272a 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#27272a 75%),linear-gradient(-45deg,transparent 75%,#27272a 75%)",
                        backgroundSize: "10px 10px",
                        backgroundPosition: "0 0,0 5px,5px -5px,-5px 0",
                      }}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={url} alt={ly.name} crossOrigin="anonymous" className="h-full w-full object-contain" />
                    </button>
                    <div className="flex flex-1 flex-col justify-between py-0.5">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[10px] text-teal-300">{ly.order}</span>
                          <span className="text-[12px] font-semibold text-zinc-100">{ly.name}</span>
                          {inCanvas && <span className="h-1.5 w-1.5 rounded-full bg-teal-400 shadow-[0_0_4px_rgba(45,212,191,0.8)]" />}
                        </div>
                        <span className="font-mono text-[9.5px] text-zinc-500">
                          {ly.depth_lo != null && ly.depth_hi != null
                            ? `depth ${ly.depth_lo.toFixed(2)}–${ly.depth_hi.toFixed(2)}`
                            : "subject"}
                          {" · "}{Math.round(ly.coverage * 100)}% cover
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        <DownloadBtn href={jobFileUrl(layersJobId, ly.png)} label="PNG" sub="RGBA" />
                        <DownloadBtn href={jobFileUrl(layersJobId, ly.exr)} label="EXR" sub="premult" accent />
                        <DownloadBtn href={jobFileUrl(layersJobId, ly.mask)} label="Mask" sub="alpha" />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </Section>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-zinc-500">
            <a href={jobFileUrl(layersJobId, result.contact)} target="_blank" rel="noreferrer" className="underline-offset-2 hover:text-teal-300 hover:underline">
              Open contact sheet ↗
            </a>
            <a href={jobFileUrl(layersJobId, result.manifest)} download className="underline-offset-2 hover:text-zinc-300 hover:underline">
              Layer manifest (JSON)
            </a>
          </div>
        </>
      )}

      {!result && (
        <p className="mt-1 text-[10px] leading-snug text-zinc-600">
          Working on <span className="font-mono text-zinc-500">{plateUrl(plateId).split("/").pop()}</span>
        </p>
      )}
    </div>
  );
}

function DownloadBtn({ href, label, sub, accent }: { href: string; label: string; sub: string; accent?: boolean }) {
  return (
    <a
      href={href}
      download
      className={`flex flex-col items-center justify-center gap-0.5 rounded-md border px-1.5 py-1 transition-colors ${
        accent
          ? "border-teal-700/60 bg-teal-900/20 text-teal-200 hover:border-teal-500 hover:bg-teal-900/40"
          : "border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800"
      }`}
    >
      <span className="text-[11px] font-semibold leading-none">{label}</span>
      <span className="font-mono text-[8.5px] leading-none text-zinc-500">{sub}</span>
    </a>
  );
}
