"use client";

import { useEffect, useState, type RefObject } from "react";
import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import type { MaskPainterHandle } from "@/components/MaskPainter";
import MatteSequenceApply from "@/components/MatteSequenceApply";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SliderInput from "@/components/ui/SliderInput";
import Tip from "@/components/ui/Tip";
import StatusPill from "@/components/StatusPill";
import {
  apiBase,
  createMatteJob,
  jobFileUrl,
  plateUrl,
  type AutoResult,
  type MatteEngine as ApiMatteEngine,
  type MatteResult,
  type PromptResult,
} from "@/lib/api";
import { confirmAction } from "@/lib/confirm";
import { useCarveStore, type MatteEngine } from "@/lib/store";
import { useJob } from "@/lib/useJob";
import { useJobSubmit } from "@/lib/useJobSubmit";

interface Props {
  plateId: string;
  /** Reference to the in-canvas mask painter so MattePanel can attach the
   *  painted mask to the next matte job when paint mode is on. */
  painterRef?: RefObject<MaskPainterHandle | null>;
  projectId?: string | null;
}

type View = "alpha" | "trimap" | "sam" | "comp";

const ENGINES: Array<{
  id: MatteEngine;
  label: string;
  caption: string;
  badge?: { text: string; tone: "ok" | "warn" };
  trimapDriven: boolean;
}> = [
  {
    id: "pymatting",
    label: "Fast",
    caption: "pymatting · closed-form",
    badge: { text: "MIT", tone: "ok" },
    trimapDriven: true,
  },
  {
    id: "vitmatte",
    // License risk is tracked outside the UI; surfacing it on every matte
    // selection is noisy for an internal team that already knows.
    label: "Hero",
    caption: "ViTMatte · best on hair",
    trimapDriven: true,
  },
  {
    id: "birefnet",
    label: "Auto",
    caption: "BiRefNet · trimap-free",
    badge: { text: "MIT", tone: "ok" },
    trimapDriven: false,
  },
];

export default function MattePanel({ plateId, painterRef, projectId }: Props) {
  const matteJobId = useCarveStore((s) => s.matteJobId);
  const setMatteJobId = useCarveStore((s) => s.setMatteJobId);
  const edgeThickness = useCarveStore((s) => s.edgeThickness);
  const setEdgeThickness = useCarveStore((s) => s.setEdgeThickness);
  const adaptiveTrimap = useCarveStore((s) => s.adaptiveTrimap);
  const setAdaptiveTrimap = useCarveStore((s) => s.setAdaptiveTrimap);
  const refineAlpha = useCarveStore((s) => s.refineAlpha);
  const setRefineAlpha = useCarveStore((s) => s.setRefineAlpha);
  const estimateForeground = useCarveStore((s) => s.estimateForeground);
  const setEstimateForeground = useCarveStore((s) => s.setEstimateForeground);
  const sources = useCarveStore((s) => s.sources);
  const activeSourceKey = useCarveStore((s) => s.activeSourceKey);
  const setActiveSource = useCarveStore((s) => s.setActiveSource);
  const removeSource = useCarveStore((s) => s.removeSource);
  const setMatteSource = useCarveStore((s) => s.setMatteSource);
  const matteSourceJobId = useCarveStore((s) => s.matteSourceJobId);
  const matteSourceLayer = useCarveStore((s) => s.matteSourceLayer);
  const autoJobId = useCarveStore((s) => s.autoJobId);
  const promptJobId = useCarveStore((s) => s.promptJobId);
  const activeLayerId = useCarveStore((s) => s.activeLayerId);
  const selectedCandidate = useCarveStore((s) => s.selectedCandidate);
  const view = useCarveStore((s) => s.matteView);
  const setView = useCarveStore((s) => s.setMatteView);
  const engine = useCarveStore((s) => s.matteEngine);
  const setEngine = useCarveStore((s) => s.setMatteEngine);

  const { data: job, error } = useJob<MatteResult>(matteJobId);
  const { submit, submitting } = useJobSubmit();
  const result = job?.status === "succeeded" ? job.result : null;
  const busy = submitting || (job && (job.status === "pending" || job.status === "running"));

  const engineSpec = ENGINES.find((e) => e.id === engine) ?? ENGINES[0];
  const trimapDriven = engineSpec.trimapDriven;

  // Auto-default source from the most recent SAM job when the queue is empty
  const autoQuery = useJob<AutoResult>(autoJobId);
  const promptQuery = useJob<PromptResult>(promptJobId);
  useEffect(() => {
    if (!trimapDriven) return;
    if (sources.length > 0) return;
    if (promptJobId && promptQuery.data?.status === "succeeded") {
      const idx = selectedCandidate;
      const url = `${apiBase}/jobs/${promptJobId}/files/cand_${idx}.png`;
      setMatteSource(promptJobId, idx, "prompt", `prompt · cand ${idx}`, url);
      return;
    }
    if (autoJobId && autoQuery.data?.status === "succeeded" && autoQuery.data.result) {
      const layers = autoQuery.data.result.layers;
      if (!layers.length) return;
      const layerId = activeLayerId ?? layers[0].id;
      const idx = layers.findIndex((l) => l.id === layerId);
      if (idx < 0) return;
      const layer = layers[idx];
      const url = jobFileUrl(autoJobId, layer.file);
      setMatteSource(autoJobId, idx, "auto", `auto · layer ${layer.id}`, url);
    }
  }, [
    trimapDriven,
    sources.length,
    promptJobId,
    promptQuery.data,
    selectedCandidate,
    autoJobId,
    autoQuery.data,
    activeLayerId,
    setMatteSource,
  ]);

  const paintMode = useCarveStore((s) => s.paintMode);

  const onRun = async () => {
    // Painted-mask path takes precedence ONLY when the user has actually
    // touched the canvas AND that touch left enough foreground to matte
    // against. Otherwise fall back to the SAM source — this is what the
    // user expects when they tick Paint mode and don't stroke (or
    // accidentally erase everything away).
    let painted: string | null = null;
    if (trimapDriven && paintMode && painterRef?.current) {
      const p = painterRef.current;
      const userTouched = p.hasStrokes();
      const fgFraction = p.foregroundFraction();
      if (userTouched && fgFraction > 0.001) {
        painted = p.exportMaskBase64() || null;
      } else if (userTouched && fgFraction <= 0.001) {
        toast.error("Paint canvas is empty", {
          description: "Either paint at least a few pixels inside the subject or turn Paint mode off to use the SAM mask.",
        });
        return;
      }
      // userTouched === false → silently fall back to derive_from_job_id
    }
    // Synthetic "painted" source (e.g. Search → Union → Send) — these
    // aren't tied to a job, so we ship the base64 mask directly. Brush
    // strokes still win if the artist also painted on top.
    if (trimapDriven && !painted) {
      const activeSource = sources.find((s) => s.key === activeSourceKey);
      if (activeSource?.kind === "painted" && activeSource.paintedMaskB64) {
        painted = activeSource.paintedMaskB64;
      }
    }

    // One-button pipeline: if the artist picked a trimap-driven engine
    // (Fast/Hero) but hasn't queued a SAM source, transparently fall
    // through to BiRefNet for THIS run. BiRefNet is trimap-free, so the
    // user gets a soft alpha out of one click rather than being scolded
    // for not running Auto/Prompt/Search first. The selected engine
    // stays as-is in the store so the next run with a source uses it.
    // This is what the lead meant by "run matte = run the pipeline".
    let effectiveEngine: ApiMatteEngine = engine as ApiMatteEngine;
    let pipelineFallback = false;
    // Painted sources cover both the brush path and synthetic Search-Union
    // composites; either way they obviate the BiRefNet fallback.
    if (trimapDriven && !painted && !matteSourceJobId) {
      effectiveEngine = "birefnet";
      pipelineFallback = true;
    }
    const body = {
      plate_id: plateId,
      engine: effectiveEngine,
      ...((effectiveEngine === "pymatting" || effectiveEngine === "vitmatte")
        ? painted
          ? {
              painted_mask_png_b64: painted,
              edge_thickness: edgeThickness,
              adaptive_trimap: adaptiveTrimap,
              refine_alpha: refineAlpha,
              estimate_foreground: estimateForeground,
            }
          : {
              derive_from_job_id: matteSourceJobId ?? undefined,
              derive_mask_index: matteSourceLayer,
              edge_thickness: edgeThickness,
              adaptive_trimap: adaptiveTrimap,
              refine_alpha: refineAlpha,
              estimate_foreground: estimateForeground,
            }
        : {}),
    };
    const { job: j, error: submitError } = await submit(createMatteJob(body));
    if (j) {
      setMatteJobId(j.id);
      if (pipelineFallback) {
        toast.success("Running end-to-end matte", {
          description: "No source mask was queued, so BiRefNet predicted the alpha directly. Send a SAM layer to Matte for hand-tuned edges.",
        });
      }
    } else {
      toast.error("Matte job failed", {
        description: submitError?.message ?? "Submit failed",
      });
    }
  };

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Matte</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Refines a SAM silhouette into a soft hero alpha, or generates one automatically.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {!result && sources.length === 0 && (
        <EmptyHint title="Pick a source first">
          Matte needs a starting silhouette. Run <span className="text-zinc-200">Auto</span>,{" "}
          <span className="text-zinc-200">Prompt</span>, or <span className="text-zinc-200">Search</span>{" "}
          and double-click a result to send it here. Or run <span className="text-zinc-200">Fast</span> /{" "}
          <span className="text-zinc-200">HQ</span> below — <span className="text-zinc-200">Auto</span>{" "}
          (BiRefNet) generates its own silhouette without a source.
        </EmptyHint>
      )}

      <Section title="Engine">
        <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
          {ENGINES.map((e) => (
            <Tip key={e.id} label={e.caption} side="bottom">
              <button
                onClick={() => setEngine(e.id)}
                className={`flex-1 rounded px-2 py-1.5 text-[11.5px] font-medium transition-all ${
                  engine === e.id
                    ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40"
                    : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                {e.label}
              </button>
            </Tip>
          ))}
        </div>
        <div className="flex items-center justify-between text-[10.5px]">
          <span className="text-zinc-500">{engineSpec.caption}</span>
          {engineSpec.badge && (
            <span
              className={`rounded-sm px-1.5 py-0.5 font-medium uppercase tracking-wide ${
                engineSpec.badge.tone === "ok"
                  ? "bg-emerald-950/40 text-emerald-300"
                  : "bg-amber-950/40 text-amber-300"
              }`}
            >
              {engineSpec.badge.text}
            </span>
          )}
        </div>
        {engine === "birefnet" && (
          <div className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[10.5px] leading-snug text-zinc-400">
            BiRefNet ignores the source mask. It predicts an alpha for whatever it
            thinks the subject is. No edge-thickness control.
          </div>
        )}
      </Section>

      {trimapDriven && (
        <Section
          title={`Sources · ${sources.length}`}
          right={
            sources.length > 0 ? (
              <span className="text-[10px] uppercase tracking-wider text-zinc-500">
                click to activate · ✕ to remove
              </span>
            ) : null
          }
        >
          {sources.length === 0 ? (
            <div className="rounded-md border border-amber-900/40 bg-amber-950/20 px-2.5 py-2 text-[11px] leading-snug text-amber-200/80">
              No source masks yet. Switch to{" "}
              <kbd className="rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-200">
                Auto
              </kbd>{" "}
              or{" "}
              <kbd className="rounded border border-zinc-700 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-200">
                Prompt
              </kbd>{" "}
              and click <span className="text-emerald-300">Send to Matte</span> on a layer.
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {sources.map((s) => {
                const isActive = s.key === activeSourceKey;
                return (
                  <div
                    key={s.key}
                    className={`group flex items-center gap-2 rounded-md border bg-zinc-900/40 p-1.5 transition-all ${
                      isActive
                        ? "border-emerald-500 ring-1 ring-emerald-500/40"
                        : "border-zinc-800 hover:border-zinc-600"
                    }`}
                  >
                    <button
                      onClick={() => setActiveSource(s.key)}
                      className="flex flex-1 items-center gap-2 text-left"
                    >
                      {s.maskUrl && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={s.maskUrl}
                          alt={s.label}
                          crossOrigin="anonymous"
                          className="h-9 w-9 rounded border border-zinc-800 bg-zinc-950 object-contain"
                        />
                      )}
                      <div className="flex flex-col">
                        <span className="text-[11.5px] font-medium text-zinc-200">
                          {s.label}
                        </span>
                        <span className="font-mono text-[9px] text-zinc-500">
                          {s.jobId.slice(0, 8)}
                        </span>
                      </div>
                    </button>
                    <Tip label="Remove from queue" side="left">
                      <button
                        onClick={() => removeSource(s.key)}
                        className="flex h-6 w-6 items-center justify-center rounded text-zinc-500 transition-colors hover:bg-red-950/40 hover:text-red-300"
                        aria-label={`remove ${s.label}`}
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                          <path d="M3 3 9 9M9 3 3 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                        </svg>
                      </button>
                    </Tip>
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      )}

      {trimapDriven && (
        <Section title="Parameters">
          <SliderInput
            label="Edge thickness"
            value={edgeThickness}
            min={1}
            max={80}
            unit="px"
            onChange={setEdgeThickness}
          />
          <QualityToggle
            label="Adaptive trimap"
            hint="Widens the unknown band on hair/fur via local variance. Captures wisps that a uniform band would miss."
            checked={adaptiveTrimap}
            onChange={setAdaptiveTrimap}
          />
          <QualityToggle
            label="Refine alpha (guided filter)"
            hint="Edge-aware smoothing post-solve. Removes stair-step at soft edges; ~40% smoother on hair."
            checked={refineAlpha}
            onChange={setRefineAlpha}
          />
          <QualityToggle
            label="Estimate unmixed foreground"
            hint="Solves I = α·F + (1−α)·B. Adds foreground.png — clean RGB for compositing over new BGs. Slower."
            checked={estimateForeground}
            onChange={setEstimateForeground}
          />
        </Section>
      )}

      {trimapDriven && <PaintControls painterRef={painterRef} />}

      <MatteSequenceApply
        plateId={plateId}
        projectId={projectId}
        engine={engine}
        edgeThickness={edgeThickness}
        // Prefer the SAM/Search/Auto/Prompt source if set; otherwise fall
        // back to the in-progress painted mask as a data: URL so the
        // tracked path can use brush-only edits as the SAM 2 keyframe.
        // Without this fallback, "Track + matte 337 frames" toasted
        // "Pick a source first" even when the artist had clearly painted
        // a usable mask.
        sourceMaskUrl={
          sources.find((s) => s.key === activeSourceKey)?.maskUrl
          ?? (paintMode && painterRef?.current?.hasStrokes()
              ? (() => {
                  const b64 = painterRef.current?.exportMaskBase64();
                  return b64 ? `data:image/png;base64,${b64}` : null;
                })()
              : null)
          ?? null
        }
      />

      <Section title="Run">
        <button
          onClick={onRun}
          disabled={Boolean(busy)}
          className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 text-[13px] font-semibold text-emerald-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
        >
          <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-emerald-950 group-disabled:bg-zinc-600" />
          {submitting ? "Submitting…" : busy ? "Running…" : `Run ${engineSpec.label}`}
        </button>

        <JobProgress
          job={job}
          expectedSeconds={engine === "vitmatte" ? 45 : engine === "birefnet" ? 8 : 12}
          warmupLabel={
            engine === "vitmatte"
              ? "Loading ViTMatte weights · ~20 s on first run"
              : engine === "birefnet"
                ? "Loading BiRefNet weights · ~15 s on first run"
                : "Preparing pymatting · JIT compile ~3 s"
          }
          submitting={submitting}
        />
      </Section>

      {error && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">
          {error.message}
        </p>
      )}
      {job?.status === "failed" && (
        <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">
          {friendlyMatteError(job.error)}
        </p>
      )}

      {result && matteJobId && (
        <>
          <Section title="View">
            <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
              {((trimapDriven
                ? ["alpha", "trimap", "sam", "comp"]
                : ["alpha", "comp"]) as View[]).map((v) => {
                const title =
                  v === "alpha"
                    ? "The refined soft matte (your output) — the alpha channel you'll ship"
                    : v === "trimap"
                      ? "Three-region map (foreground / background / unknown) fed to the matte engine"
                      : v === "sam"
                        ? "The binary SAM source mask that fed the matte — the input, not the result"
                        : "Plate composited with alpha onto a checker background — compositor's view";
                const label =
                  v === "sam" ? "Source" : v === "alpha" ? "Alpha" : v === "trimap" ? "Trimap" : "Comp";
                return (
                  <button
                    key={v}
                    onClick={() => setView(v)}
                    className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-all ${
                      view === v
                        ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40"
                        : "text-zinc-500 hover:text-zinc-200"
                    }`}
                    title={title}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 px-0.5 text-[10.5px] leading-snug text-zinc-500">
              {view === "alpha" && "Refined soft matte — your output deliverable."}
              {view === "trimap" && "FG / BG / unknown bands fed to the solver."}
              {view === "sam" && "The binary SAM input that seeded this matte. Switch to Alpha to see the refined result."}
              {view === "comp" && "Cutout preview over a checker background."}
            </p>
          </Section>

          <MatteExportSection
            view={view}
            matteJobId={matteJobId}
            result={result}
            plateId={plateId}
            samSourceUrl={sources.find((s) => s.key === activeSourceKey)?.maskUrl ?? null}
          />
        </>
      )}
    </div>
  );
}

/** Export options follow the View tab — what you see is what you download.
 *  Alpha keeps the EXR primary (the compositor deliverable). Trimap / SAM
 *  surface their own PNG. Comp is rendered client-side from plate × alpha so
 *  the artist can ship a clean cut-out without bouncing through Nuke. */
function MatteExportSection({
  view,
  matteJobId,
  result,
  plateId,
  samSourceUrl,
}: {
  view: View;
  matteJobId: string;
  result: MatteResult;
  plateId: string;
  samSourceUrl: string | null;
}) {
  return (
    <Section title="Export">
      {view === "alpha" && (
        <>
          <a
            href={jobFileUrl(matteJobId, result.alpha_exr)}
            download
            className="group flex h-10 items-center justify-between rounded-md border border-emerald-700/50 bg-gradient-to-b from-emerald-900/40 to-emerald-950/40 px-3 transition-all hover:border-emerald-500 hover:from-emerald-900/60 hover:to-emerald-950/60"
          >
            <span className="flex items-center gap-2">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-emerald-300">
                <path d="M8 2v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
              <span className="text-[12.5px] font-semibold text-emerald-100">alpha.exr</span>
            </span>
            <span className="font-mono text-[10px] text-emerald-300/70 group-hover:text-emerald-200">
              Nuke · linear float32
            </span>
          </a>
          <a
            href={jobFileUrl(matteJobId, result.alpha)}
            download
            className="flex h-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
          >
            Also alpha.png (preview)
          </a>
        </>
      )}

      {view === "trimap" && (
        <a
          href={jobFileUrl(matteJobId, result.trimap)}
          download
          className="group flex h-10 items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
        >
          <span className="flex items-center gap-2">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-zinc-400 group-hover:text-zinc-200">
              <path d="M8 2v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
            <span className="text-[12.5px] font-semibold text-zinc-100">trimap.png</span>
          </span>
          <span className="font-mono text-[10px] text-zinc-500 group-hover:text-zinc-400">
            3-class label
          </span>
        </a>
      )}

      {view === "sam" && (
        samSourceUrl ? (
          <a
            href={samSourceUrl}
            download="sam_source.png"
            className="group flex h-10 items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
          >
            <span className="flex items-center gap-2">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-zinc-400 group-hover:text-zinc-200">
                <path d="M8 2v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
              <span className="text-[12.5px] font-semibold text-zinc-100">sam_source.png</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-500 group-hover:text-zinc-400">
              source silhouette
            </span>
          </a>
        ) : (
          <p className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[11px] text-zinc-500">
            No SAM source attached to this matte.
          </p>
        )
      )}

      {view === "comp" && (
        <>
          <CompDownloadButton plateId={plateId} alphaUrl={jobFileUrl(matteJobId, result.alpha)} />
          <a
            href={jobFileUrl(matteJobId, result.alpha_exr)}
            download
            className="flex h-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
          >
            Also alpha.exr
          </a>
        </>
      )}
    </Section>
  );
}

/** Render `plate × alpha` to an RGBA PNG client-side and trigger a download.
 *  The "comp" view in the centre player is just a preview — there's no
 *  pre-baked file on the server. Doing the comp in-browser keeps the
 *  matte job's output dir lean and gives the user a clean cut-out (no
 *  checker baked in) suitable for stills / Slack / quick previews. */
function CompDownloadButton({
  plateId,
  alphaUrl,
}: {
  plateId: string;
  alphaUrl: string;
}) {
  const [busy, setBusy] = useState(false);
  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const url = await renderCompCutoutPng(plateUrl(plateId), alphaUrl);
      const a = document.createElement("a");
      a.href = url;
      a.download = "comp.png";
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Give the browser a tick to start the download before revoking the
      // blob URL; revoking too eagerly can cancel the download on Safari.
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    } catch (e) {
      toast.error("Comp render failed", { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className="group flex h-10 items-center justify-between rounded-md border border-emerald-700/50 bg-gradient-to-b from-emerald-900/40 to-emerald-950/40 px-3 transition-all hover:border-emerald-500 hover:from-emerald-900/60 hover:to-emerald-950/60 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span className="flex items-center gap-2">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-emerald-300">
          <path d="M8 2v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        <span className="text-[12.5px] font-semibold text-emerald-100">
          {busy ? "Rendering…" : "comp.png"}
        </span>
      </span>
      <span className="font-mono text-[10px] text-emerald-300/70 group-hover:text-emerald-200">
        plate × alpha · RGBA
      </span>
    </button>
  );
}

async function renderCompCutoutPng(plateSrc: string, alphaSrc: string): Promise<string> {
  const [plate, alpha] = await Promise.all([loadImage(plateSrc), loadImage(alphaSrc)]);
  // Plate dictates the output canvas dimensions. Alpha is upscaled/squashed
  // to match — the server already produces alpha at plate resolution, so
  // this is a no-op in practice but keeps the math defensive.
  const w = plate.naturalWidth;
  const h = plate.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.drawImage(plate, 0, 0, w, h);
  const plateData = ctx.getImageData(0, 0, w, h);

  const alphaCanvas = document.createElement("canvas");
  alphaCanvas.width = w;
  alphaCanvas.height = h;
  const alphaCtx = alphaCanvas.getContext("2d");
  if (!alphaCtx) throw new Error("2D canvas context unavailable");
  alphaCtx.drawImage(alpha, 0, 0, w, h);
  const alphaData = alphaCtx.getImageData(0, 0, w, h);

  // Alpha PNG is grayscale; pull the matte from the red channel.
  for (let i = 0; i < plateData.data.length; i += 4) {
    plateData.data[i + 3] = alphaData.data[i];
  }
  ctx.putImageData(plateData, 0, 0);

  const blob: Blob = await new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("toBlob returned null"))),
      "image/png",
    ),
  );
  return URL.createObjectURL(blob);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`failed to load ${src}`));
    img.src = src;
  });
}

/** Brush controls panel — shown only for trimap-driven engines. When paint
 *  mode is enabled the editor draws a MaskPainter overlay on top of the
 *  viewer; the next Run sends the painted mask as the trimap source. */
/** Translate the runner's "ExceptionType: message" string into something a
 *  compositor can act on. Falls back to the raw message for any error we
 *  haven't seen the shape of. */
function friendlyMatteError(raw: string | null | undefined): string {
  if (!raw) return "Matte job failed for an unknown reason.";
  // Strip "ValueError: " / "RuntimeError: " prefixes — they leak implementation.
  const stripped = raw.replace(/^[A-Z][A-Za-z]*Error:\s*/, "");

  const lower = stripped.toLowerCase();
  if (lower.includes("source mask is empty")) {
    return "The source mask was empty after preprocessing. Either paint more inside the subject, pick a different SAM layer, or run Auto / Prompt again to get a fuller silhouette.";
  }
  if (lower.includes("trimap did not contain")) {
    return "The trimap had no ambiguous edge band for the engine to refine. Try increasing Edge thickness, or paint a tighter mask inside the subject.";
  }
  if (lower.includes("cuda out of memory") || lower.includes("oom")) {
    return "GPU ran out of memory on this plate. Try a smaller plate, lower Edge thickness, or the Fast engine.";
  }
  if (lower.includes("not usable") || lower.includes("not found")) {
    return "The source job for this matte is gone (deleted or evicted). Re-run Auto / Prompt / Search and try again.";
  }
  return stripped.length > 200 ? stripped.slice(0, 200) + "…" : stripped;
}


function QualityToggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (b: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer flex-col gap-0.5 rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 transition-colors hover:border-zinc-700">
      <span className="flex items-center justify-between text-[11.5px] text-zinc-300">
        <span className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => onChange(e.target.checked)}
            className="h-3.5 w-3.5 accent-emerald-500"
          />
          {label}
        </span>
        <span className="font-mono text-[10px] text-zinc-500">
          {checked ? "on" : "off"}
        </span>
      </span>
      <span className="pl-[22px] text-[10px] leading-snug text-zinc-500">{hint}</span>
    </label>
  );
}

function PaintControls({ painterRef }: { painterRef?: RefObject<MaskPainterHandle | null> }) {
  const paintMode = useCarveStore((s) => s.paintMode);
  const setPaintMode = useCarveStore((s) => s.setPaintMode);
  const brushSize = useCarveStore((s) => s.brushSize);
  const setBrushSize = useCarveStore((s) => s.setBrushSize);
  const brushKind = useCarveStore((s) => s.brushKind);
  const setBrushKind = useCarveStore((s) => s.setBrushKind);

  return (
    <Section title="Brush">
      <label className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[11.5px] text-zinc-300">
        <span className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={paintMode}
            onChange={(e) => setPaintMode(e.target.checked)}
            className="h-3.5 w-3.5 accent-emerald-500"
          />
          Paint mode
        </span>
        <span className="font-mono text-[10px] text-zinc-500">
          {paintMode ? "active" : "off"}
        </span>
      </label>

      {paintMode && (
        <div className="flex flex-col gap-2 rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
          <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
            {(["paint", "erase"] as const).map((k) => (
              <button
                key={k}
                onClick={() => setBrushKind(k)}
                className={`flex-1 rounded px-2 py-1 text-[11px] font-medium capitalize transition-all ${
                  brushKind === k
                    ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40"
                    : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                {k}
              </button>
            ))}
          </div>

          <SliderInput
            label="Brush size"
            value={brushSize}
            min={2}
            max={200}
            unit="px"
            onChange={setBrushSize}
          />

          <div className="grid grid-cols-2 gap-1.5">
            <Tip label="Undo last stroke" shortcut="⌘ Z" side="top">
              <button
                onClick={() => painterRef?.current?.undo()}
                className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
              >
                Undo
              </button>
            </Tip>
            <Tip label="Clear all paint" side="top">
              <button
                onClick={async () => {
                  if (await confirmAction({
                    title: "Clear all paint?",
                    message: "This can't be undone.",
                    destructive: true,
                  })) {
                    painterRef?.current?.clear();
                  }
                }}
                className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-red-700 hover:bg-red-950/30 hover:text-red-300"
              >
                Clear
              </button>
            </Tip>
          </div>

          <p className="text-[10px] leading-snug text-zinc-500">
            Painting overrides the SAM source mask on the next Run. The painted
            mask is sent inline (base64 PNG, capped at 2K) and trimaped server-side
            with the edge thickness above.
          </p>
        </div>
      )}
    </Section>
  );
}
