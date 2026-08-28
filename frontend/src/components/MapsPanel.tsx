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
import { confirmAction } from "@/lib/confirm";
import {
  createMapsJob,
  createMapsVideoJob,
  jobFileUrl,
  plateUrl,
  type MapsResult,
  type MapsVideoResult,
  type MapType,
} from "@/lib/api";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";
import { useJobSubmit } from "@/lib/useJobSubmit";

interface Props {
  plateId: string;
  projectId?: string | null;
  /** Painter handle for the MaskPainter the project page mounts in Maps
   *  paint mode — read on Run to isolate the maps to a painted region. */
  painterRef?: RefObject<MaskPainterHandle | null>;
  /** Ordered plate ids of the sequence in view. When present (>1) the panel
   *  surfaces "Video maps" — depth/normals across the whole clip. */
  sequencePlateIds?: string[];
  /** Sequence frame rate, for the output preview video. */
  fps?: number;
}

const MAP_DEFS: Array<{ id: MapType; label: string; blurb: string; icon: string }> = [
  {
    id: "depth",
    label: "Depth",
    blurb: "Relative depth · Z-pass for DoF, fog, 3D",
    icon: "M2 12h12M8 4l-4 4 4 4M8 12v-9",
  },
  {
    id: "normals",
    label: "Normals",
    blurb: "Surface normals · relight & detail",
    icon: "M8 2l5 9H3l5-9zM8 11v3",
  },
];

export default function MapsPanel({ plateId, painterRef, sequencePlateIds, fps }: Props) {
  const mapsJobId = useCarveStore((s) => s.mapsJobId);
  const setMapsJobId = useCarveStore((s) => s.setMapsJobId);
  const propagateJobId = useCarveStore((s) => s.propagateJobId);
  const mapsViewUrl = useCarveStore((s) => s.mapsViewUrl);
  const setMapsViewUrl = useCarveStore((s) => s.setMapsViewUrl);
  const paintMode = useCarveStore((s) => s.paintMode);
  const setPaintMode = useCarveStore((s) => s.setPaintMode);
  const brushSize = useCarveStore((s) => s.brushSize);
  const setBrushSize = useCarveStore((s) => s.setBrushSize);
  const brushKind = useCarveStore((s) => s.brushKind);
  const setBrushKind = useCarveStore((s) => s.setBrushKind);

  const [selected, setSelected] = useState<Record<MapType, boolean>>({
    depth: true,
    normals: true,
  });
  const [roiHires, setRoiHires] = useState(false);

  // Video maps (whole-sequence) state.
  const isSequence = Boolean(sequencePlateIds && sequencePlateIds.length > 1);
  // Video job id lives in the store so the rendered clip survives tab switches.
  const vidJobId = useCarveStore((s) => s.mapsVideoJobId);
  const setVidJobId = useCarveStore((s) => s.setMapsVideoJobId);
  const [isolateTrack, setIsolateTrack] = useState(true);

  const { data: job, error } = useJob<MapsResult>(mapsJobId);
  const { data: vidJob } = useJob<MapsVideoResult>(vidJobId);
  const { submit, submitting } = useJobSubmit();

  const chosen = (Object.keys(selected) as MapType[]).filter((m) => selected[m]);
  const result = job?.status === "succeeded" ? job.result : null;
  const busy = submitting || (job && (job.status === "pending" || job.status === "running"));

  const vidResult = vidJob?.status === "succeeded" ? vidJob.result : null;
  const vidBusy = vidJob && (vidJob.status === "pending" || vidJob.status === "running");

  const onRunVideo = async () => {
    if (chosen.length === 0) {
      toast.error("Pick at least one map", { description: "Depth, Normals, or both." });
      return;
    }
    const useTrack = isolateTrack && Boolean(propagateJobId);
    const { job: created, error: e } = await submit(
      createMapsVideoJob({
        plate_ids: sequencePlateIds!,
        map_types: chosen,
        fps: fps && fps > 0 ? fps : 24,
        derive_from_job_id: useTrack ? propagateJobId! : undefined,
      }),
    );
    if (created) setVidJobId(created.id);
    else toast.error("Video maps failed", { description: e?.message ?? "Submit failed" });
  };

  // When a fresh result lands, snap the big canvas to the first extracted map
  // (depth by default) so the user sees output immediately — once per job.
  const defaultedRef = useRef<string | null>(null);
  useEffect(() => {
    if (result && mapsJobId && defaultedRef.current !== mapsJobId) {
      defaultedRef.current = mapsJobId;
      const first = result.map_types.find((m) => result.outputs[m]);
      if (first) setMapsViewUrl(jobFileUrl(mapsJobId, result.outputs[first]!.preview));
    }
  }, [result, mapsJobId, setMapsViewUrl]);

  const toggleMap = (m: MapType) => setSelected((s) => ({ ...s, [m]: !s[m] }));

  // Which pass the centre canvas is currently showing (null/"" = the plate).
  const canvasMap: MapType | "plate" = !mapsViewUrl
    ? "plate"
    : (result?.map_types.find(
        (m) => result.outputs[m] && mapsJobId && jobFileUrl(mapsJobId, result.outputs[m]!.preview) === mapsViewUrl,
      ) ?? "plate");
  const showInCanvas = (m: MapType | "plate") => {
    if (m === "plate" || !mapsJobId || !result) return setMapsViewUrl(null);
    const out = result.outputs[m];
    if (out) setMapsViewUrl(jobFileUrl(mapsJobId, out.preview));
  };

  const onRun = async () => {
    if (chosen.length === 0) {
      toast.error("Pick at least one map", { description: "Depth, Normals, or both." });
      return;
    }
    // Region is opt-in: only attach a painted mask when paint mode is on and
    // the artist actually drew something. Empty paint → full-frame extraction.
    let painted: string | undefined;
    if (paintMode && painterRef?.current) {
      const b64 = painterRef.current.exportMaskBase64();
      if (b64 && b64.length > 64) painted = b64;
    }
    const { job: created, error: submitError } = await submit(
      createMapsJob({
        plate_id: plateId,
        map_types: chosen,
        painted_mask_png_b64: painted,
        roi_hires: roiHires && Boolean(painted) && selected.normals,
      }),
    );
    if (created) setMapsJobId(created.id);
    else toast.error("Maps job failed", { description: submitError?.message ?? "Submit failed" });
  };

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Maps</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Depth &amp; surface-normal passes from one image — display PNG plus a
            float EXR for comp &amp; 3D.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {!result && !busy && (
        <EmptyHint title="Extract geometry maps">
          Pick <span className="text-zinc-200">Depth</span> and/or{" "}
          <span className="text-zinc-200">Normals</span>, then Run. Optionally paint
          a region to isolate just one subject. Outputs download as PNG + EXR.
        </EmptyHint>
      )}

      <Section title="Maps to extract">
        <div className="grid grid-cols-2 gap-2">
          {MAP_DEFS.map((m) => {
            const on = selected[m.id];
            return (
              <button
                key={m.id}
                onClick={() => toggleMap(m.id)}
                aria-pressed={on}
                className={`group flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition-all ${
                  on
                    ? "border-emerald-500/70 bg-emerald-950/20 ring-1 ring-emerald-500/40"
                    : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-600"
                }`}
              >
                <span className="flex items-center justify-between">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                    className={on ? "text-emerald-300" : "text-zinc-500"}>
                    <path d={m.icon} stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <span className={`h-3.5 w-3.5 rounded-full border transition-colors ${
                    on ? "border-emerald-400 bg-emerald-400/90" : "border-zinc-600"
                  }`}>
                    {on && (
                      <svg viewBox="0 0 16 16" className="text-emerald-950"><path d="M4 8.5l2.5 2.5L12 5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    )}
                  </span>
                </span>
                <span className={`text-[12.5px] font-semibold ${on ? "text-zinc-50" : "text-zinc-300"}`}>
                  {m.label}
                </span>
                <span className="text-[10px] leading-snug text-zinc-500">{m.blurb}</span>
              </button>
            );
          })}
        </div>
      </Section>

      <Section
        title="Region"
        right={
          <span className="font-mono text-[10px] text-zinc-500">
            {paintMode ? "painting" : "full frame"}
          </span>
        }
      >
        <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
          {([["off", "Full frame"], ["on", "Paint region"]] as const).map(([k, label]) => {
            const active = (k === "on") === paintMode;
            return (
              <button
                key={k}
                onClick={() => setPaintMode(k === "on")}
                className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-all ${
                  active ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40" : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {paintMode && (
          <div className="mt-2 flex flex-col gap-2 rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
            <p className="text-[10px] leading-snug text-zinc-400">
              Paint the area to isolate — depth runs full-frame for correct scale,
              then everything outside your region is cleared. Empty paint = full frame.
            </p>
            <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
              {(["paint", "erase"] as const).map((k) => (
                <button
                  key={k}
                  onClick={() => setBrushKind(k)}
                  className={`flex-1 rounded px-2 py-1 text-[11px] font-medium capitalize transition-all ${
                    brushKind === k ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40" : "text-zinc-500 hover:text-zinc-200"
                  }`}
                >
                  {k}
                </button>
              ))}
            </div>
            <SliderInput label="Brush size" value={brushSize} min={2} max={200} unit="px" onChange={setBrushSize} />
            <div className="grid grid-cols-2 gap-1.5">
              <button
                onClick={() => painterRef?.current?.undo()}
                className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
              >
                Undo
              </button>
              <button
                onClick={async () => {
                  if (await confirmAction({ title: "Clear all paint?", message: "This can't be undone.", destructive: true })) {
                    painterRef?.current?.clear();
                  }
                }}
                className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-red-700 hover:bg-red-950/30 hover:text-red-300"
              >
                Clear
              </button>
            </div>
            {selected.normals && (
              <label className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[11px] text-zinc-300">
                <span className="flex items-center gap-2">
                  <input type="checkbox" checked={roiHires} onChange={(e) => setRoiHires(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500" />
                  Hi-res normals on region
                </span>
                <span className="font-mono text-[10px] text-zinc-500">slower</span>
              </label>
            )}
          </div>
        )}
      </Section>

      <Section title="Run">
        <Tip label="Extract the selected maps" shortcut="⌘ ↵" side="right">
          <button
            onClick={onRun}
            data-testid="maps-run"
            disabled={Boolean(busy) || chosen.length === 0}
            className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 text-[13px] font-semibold text-emerald-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
          >
            <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-emerald-950 group-disabled:bg-zinc-600" />
            {submitting ? "Submitting…" : busy ? "Running…" : `Extract ${chosen.length === 2 ? "maps" : chosen[0] ?? "maps"}`}
          </button>
        </Tip>

        <JobProgress
          job={job}
          expectedSeconds={selected.normals ? 8 : 3}
          warmupLabel="Loading map weights · first run downloads & warms (~20–40s)"
          submitting={submitting}
        />
      </Section>

      {isSequence && (
        <Section
          title={`Video maps · ${sequencePlateIds!.length} frames`}
          right={vidResult ? (
            <button onClick={() => setVidJobId(null)} className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-red-400">
              Clear
            </button>
          ) : undefined}
        >
          <p className="text-[10.5px] leading-snug text-zinc-500">
            Run the selected maps across the whole clip → a preview video + a
            float-EXR frame sequence. Depth is normalized once across the clip
            so it doesn&apos;t flicker.
          </p>

          {propagateJobId ? (
            <label className="flex items-center justify-between rounded-md border border-violet-700/30 bg-violet-950/10 px-2 py-1.5 text-[11px] text-zinc-300">
              <span className="flex items-center gap-2">
                <input type="checkbox" checked={isolateTrack} onChange={(e) => setIsolateTrack(e.target.checked)} className="h-3.5 w-3.5 accent-violet-500" />
                Isolate tracked subject
              </span>
              <span className="font-mono text-[10px] text-violet-300/70">tracked</span>
            </label>
          ) : (
            <p className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 text-[10px] leading-snug text-zinc-500">
              Want just one subject? <span className="text-zinc-300">Prompt → Track</span> it first,
              then its mask isolates the maps here. Otherwise this maps the full frame.
            </p>
          )}

          <button
            onClick={onRunVideo}
            data-testid="maps-video-run"
            disabled={Boolean(vidBusy) || chosen.length === 0}
            className="group relative flex h-9 w-full items-center justify-center rounded-md bg-gradient-to-b from-violet-400 to-violet-500 px-3 text-[13px] font-semibold text-violet-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-violet-300 hover:to-violet-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
          >
            <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-violet-950 group-disabled:bg-zinc-600" />
            {vidBusy ? "Rendering clip…" : `Extract video ${chosen.length === 2 ? "maps" : chosen[0] ?? "maps"}`}
          </button>

          <JobProgress
            job={vidJob}
            expectedSeconds={Math.max(8, Math.round(sequencePlateIds!.length * (selected.normals ? 1.2 : 0.5)))}
            warmupLabel="Processing every frame — depth is fast, normals slower"
            submitting={false}
          />

          {vidJob?.status === "failed" && (
            <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{vidJob.error}</p>
          )}

          {vidResult && vidJobId && (
            <div className="flex flex-col gap-3">
              {vidResult.tracked && (
                <p className="rounded-md border border-violet-800/40 bg-violet-950/15 px-2 py-1 text-[10px] text-violet-200/80">
                  Isolated to the tracked subject across all {vidResult.n_frames} frames.
                </p>
              )}
              {vidResult.map_types.map((m) => {
                const o = vidResult.outputs[m];
                if (!o) return null;
                return (
                  <div key={m} className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-zinc-200">{m === "depth" ? "Depth" : "Normals"} video</span>
                      <span className="font-mono text-[9px] text-zinc-500">{vidResult.n_frames}f · {vidResult.fps}fps</span>
                    </div>
                    {o.video && (
                      // eslint-disable-next-line jsx-a11y/media-has-caption
                      <video
                        src={jobFileUrl(vidJobId, o.video)}
                        controls
                        loop
                        muted
                        crossOrigin="anonymous"
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950"
                      />
                    )}
                    <div className="grid grid-cols-2 gap-1.5">
                      {o.video && <DownloadBtn href={jobFileUrl(vidJobId, o.video)} label="MP4" sub="preview" />}
                      <DownloadBtn href={jobFileUrl(vidJobId, o.exr_zip)} label="EXR seq" sub="zip · comp/3D" accent />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      )}

      {error && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{error.message}</p>
      )}
      {job?.status === "failed" && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">{job.error}</p>
      )}

      {result && mapsJobId && (
        <>
          <div className="-mb-1 flex items-center justify-between">
            <span className="text-[10px] uppercase tracking-[0.16em] text-violet-400/80">Result</span>
            <button
              onClick={() => { setMapsViewUrl(null); setMapsJobId(null); }}
              className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-red-400"
            >
              Clear · run again
            </button>
          </div>
          {result.masked && (
            <p className="-mb-1 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 text-[10.5px] text-zinc-400">
              Isolated to your painted region — pixels outside are cleared in every pass.
            </p>
          )}

          {/* Drive the big centre canvas — the result's headline affordance. */}
          <Section title="View in canvas">
            <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
              {(["plate", ...result.map_types] as Array<MapType | "plate">).map((m) => {
                const active = canvasMap === m;
                const label = m === "plate" ? "Plate" : m === "depth" ? "Depth" : "Normals";
                return (
                  <button
                    key={m}
                    data-testid={`maps-view-${m}`}
                    onClick={() => showInCanvas(m)}
                    className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-all ${
                      active
                        ? m === "plate"
                          ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40"
                          : "bg-violet-500/25 text-violet-100 shadow-inner shadow-black/40"
                        : "text-zinc-500 hover:text-zinc-200"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] leading-snug text-zinc-500">
              Switch what the main canvas shows — zoom &amp; pan the full-res pass.
            </p>
          </Section>

          {result.map_types.map((m) => {
            const out = result.outputs[m];
            if (!out) return null;
            return (
              <Section
                key={m}
                title={m === "depth" ? "Depth" : "Normals"}
                right={
                  canvasMap === m ? (
                    <span className="flex items-center gap-1 text-[9.5px] font-medium uppercase tracking-wider text-violet-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-violet-400 shadow-[0_0_4px_rgba(167,139,250,0.8)]" />
                      in canvas
                    </span>
                  ) : (
                    <button
                      onClick={() => showInCanvas(m)}
                      className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-violet-300"
                    >
                      show in canvas
                    </button>
                  )
                }
              >
                <a
                  href={jobFileUrl(mapsJobId, out.preview)}
                  target="_blank"
                  rel="noreferrer"
                  className="group relative block overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
                  title="Open full-res preview"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={jobFileUrl(mapsJobId, out.preview)}
                    alt={`${m} map`}
                    crossOrigin="anonymous"
                    className="block max-h-[44vh] w-full object-contain"
                  />
                  <span className="pointer-events-none absolute right-1.5 top-1.5 rounded bg-black/60 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-zinc-300 opacity-0 transition-opacity group-hover:opacity-100">
                    open ↗
                  </span>
                </a>
                <div className="grid grid-cols-3 gap-1.5">
                  <DownloadBtn href={jobFileUrl(mapsJobId, out.preview)} label="PNG" sub="8-bit" />
                  {out.preview16 && (
                    <DownloadBtn href={jobFileUrl(mapsJobId, out.preview16)} label="PNG" sub="16-bit" />
                  )}
                  <DownloadBtn href={jobFileUrl(mapsJobId, out.exr)} label="EXR" sub={m === "depth" ? "Z float" : "XYZ float"} accent />
                </div>
              </Section>
            );
          })}

          {result.mask && (
            <a
              href={jobFileUrl(mapsJobId, result.mask)}
              download
              className="text-center text-[10.5px] text-zinc-500 underline-offset-2 hover:text-zinc-300 hover:underline"
            >
              Download region mask
            </a>
          )}
        </>
      )}

      {/* Subtle source/plate note keeps parity with other panels' footer. */}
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
      className={`flex flex-col items-center justify-center gap-0.5 rounded-md border px-2 py-1.5 transition-colors ${
        accent
          ? "border-emerald-700/60 bg-emerald-900/20 text-emerald-200 hover:border-emerald-500 hover:bg-emerald-900/40"
          : "border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800"
      }`}
    >
      <span className="text-[12px] font-semibold leading-none">{label}</span>
      <span className="font-mono text-[9px] leading-none text-zinc-500">{sub}</span>
    </a>
  );
}
