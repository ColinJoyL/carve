"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import type { MaskPainterHandle } from "@/components/MaskPainter";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SliderInput from "@/components/ui/SliderInput";
import Tip from "@/components/ui/Tip";
import { confirmAction } from "@/lib/confirm";
import {
  corsUrl,
  createCleanPlateJob,
  createPromptJob,
  createPropagateJob,
  createSearchJob,
  getJob,
  jobFileUrl,
  plateUrl,
  type CleanPlateEngine,
  type CleanPlateResult,
  type JobInfo,
  type PromptResult,
  type PropagateResult,
  type SearchResult,
} from "@/lib/api";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";

// ── Inpaint-engine selection ───────────────────────────────────────────────
// Auto routes per shot; the rest are explicit. VOID is meant to be the only
// engine that cleanly erases locked-off human subjects (ProPainter ghosts a
// body-shaped smear), so Auto would send human subjects there.
//
// Engine availability flags. Both diffusion engines were repaired (the bridges
// were collapsing to 16×16 from a max_size=-1 default); leave a flag each so a
// future regression can be gated without ripping out the UI.
type EngineChoice = "auto" | "fast" | "quality" | "physics";
const VOID_READY = true;
const DIFFUERASER_READY = true;
// DiffuEraser's pipeline needs a minimum clip length; shorter clips raise
// "effective video duration is too short". Disable it below this.
const DIFFUERASER_MIN_FRAMES = 22;
const HUMAN_RE =
  /\b(person|people|man|men|woman|women|child|children|kid|kids|guy|guys|girl|boy|human|humans|pedestrian|pedestrians|crowd|figure|actor|model|someone|somebody|lady|dude|player|dancer|rider|cyclist)\b/i;
/** Whether a picker choice can currently be selected for a clip of `nFrames`. */
function engineSelectable(choice: EngineChoice, nFrames: number): boolean {
  if (choice === "physics") return VOID_READY;
  if (choice === "quality") return DIFFUERASER_READY && nFrames >= DIFFUERASER_MIN_FRAMES;
  return true; // auto + fast always available
}
function resolveCleanEngine(choice: EngineChoice, subject: string, nFrames: number): CleanPlateEngine {
  if (choice === "physics" && VOID_READY) return "void";
  if (choice === "quality" && DIFFUERASER_READY && nFrames >= DIFFUERASER_MIN_FRAMES) return "diffueraser";
  // Auto: route people / locked-off shots to VOID (clean erase), else ProPainter.
  if (choice === "auto" && VOID_READY && HUMAN_RE.test(subject)) return "void";
  return "propainter"; // fast default + safe fallback for any gated pick
}
const ENGINE_LABEL: Record<CleanPlateEngine, string> = {
  propainter: "ProPainter · fast",
  diffueraser: "DiffuEraser · cleaner, ~3× slower",
  void: "VOID · physics-aware, slower",
};

interface Props {
  plateId: string;
  /** Ordered plate ids of the sequence in view. Object removal needs ≥2 frames. */
  sequencePlateIds?: string[];
  /** Sequence id, for the full-screen Erase result viewer. */
  sequenceId?: string | null;
  /** Brush painter the page mounts over the source — lets the user refine
   *  exactly what gets erased before running. */
  painterRef?: RefObject<MaskPainterHandle | null>;
}

type Phase =
  | { kind: "idle" }
  | { kind: "finding" }
  | { kind: "refining" }
  | { kind: "tracking"; jobId: string }
  | { kind: "removing"; jobId: string }
  | { kind: "done" };

/** Object removal as a first-class editor mode: name a subject, and it's
 *  found (SAM 3), tracked across the clip (SAM 2 video), and erased every
 *  frame (inpaint). Consolidates the scattered erase entry points. */
export default function RemovePanel({ plateId, sequencePlateIds, sequenceId, painterRef }: Props) {
  const router = useRouter();
  const isSequence = Boolean(sequencePlateIds && sequencePlateIds.length > 1);
  // Store-backed so the whole Remove flow survives a tab switch.
  const subject = useCarveStore((s) => s.removeSubject);
  const setSubject = useCarveStore((s) => s.setRemoveSubject);
  const found = useCarveStore((s) => s.removeFound);
  const setFound = useCarveStore((s) => s.setRemoveFound);
  const removeCleanJobId = useCarveStore((s) => s.removeCleanJobId);
  const setRemoveCleanJobId = useCarveStore((s) => s.setRemoveCleanJobId);
  // Re-attaches to the clean-plate job on remount → a running inpaint + its
  // preview reappear when you come back to the tab.
  const cleanQuery = useJob<CleanPlateResult>(removeCleanJobId);
  const cleanData = cleanQuery.data;

  const [dilation, setDilation] = useState(8);
  const [engineChoice, setEngineChoice] = useState<EngineChoice>("auto");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [propJob, setPropJob] = useState<JobInfo<PropagateResult> | null>(null);
  const cancelled = useRef(false);

  // Brush refine — the page mounts the painter when paintMode is on; we seed it
  // with the found mask so the user adjusts the actual found subject.
  const paintMode = useCarveStore((s) => s.paintMode);
  const setPaintMode = useCarveStore((s) => s.setPaintMode);
  const brushSize = useCarveStore((s) => s.brushSize);
  const setBrushSize = useCarveStore((s) => s.setBrushSize);
  const brushKind = useCarveStore((s) => s.brushKind);
  const setBrushKind = useCarveStore((s) => s.setBrushKind);
  const setRemoveSeedMaskUrl = useCarveStore((s) => s.setRemoveSeedMaskUrl);

  // Keep the painter seed in sync with the found subject (so toggling Brush on
  // starts from what SAM found). Cleared when there's no preview.
  useEffect(() => {
    setRemoveSeedMaskUrl(found?.maskUrl ?? null);
  }, [found?.maskUrl, setRemoveSeedMaskUrl]);
  // Leaving the panel shouldn't strand paint mode on.
  useEffect(() => () => setPaintMode(false), [setPaintMode]);

  // Toast once when the clean-plate finishes (even if it completed while the
  // user was on another tab and we re-attached on return).
  const notifiedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!removeCleanJobId || !cleanData || notifiedRef.current === removeCleanJobId) return;
    if (cleanData.status === "succeeded") {
      notifiedRef.current = removeCleanJobId;
      toast.success("Clean plate ready");
    } else if (cleanData.status === "failed") {
      notifiedRef.current = removeCleanJobId;
      toast.error("Remove failed", { description: cleanData.error ?? undefined });
    }
  }, [cleanData, removeCleanJobId]);

  // Treat "job id set but first poll not back yet" as running too, so the
  // Remove button stays disabled (no double-submit) and the result panel shows
  // immediately on submit.
  const cleanDone = cleanData?.status === "succeeded";
  const cleanFailed = cleanData?.status === "failed";
  const cleanRunning = Boolean(removeCleanJobId && !cleanDone && !cleanFailed);
  const resultVideo = cleanDone && cleanData?.result?.preview && removeCleanJobId
    ? jobFileUrl(removeCleanJobId, cleanData.result.preview)
    : null;
  const busy = phase.kind === "finding" || phase.kind === "refining" || phase.kind === "tracking" || cleanRunning;

  // Clear this tab's result so the user can start over.
  const clearResult = () => {
    cancelled.current = true;
    setFound(null);
    setRemoveCleanJobId(null);
    setPropJob(null);
    setPhase({ kind: "idle" });
  };

  // Step 1 — find the subject on the current frame and PREVIEW it (no changes).
  const runFind = async () => {
    const text = subject.trim();
    if (!text) {
      toast.error("Name the subject to remove", { description: 'e.g. "the person", "the car"' });
      return;
    }
    if (!sequencePlateIds || sequencePlateIds.length < 2 || !sequenceId) {
      toast.error("Object removal needs a frame sequence");
      return;
    }
    cancelled.current = false;
    try {
      setPhase({ kind: "finding" });
      const searchJob = await createSearchJob({ plate_id: plateId, text, engine: "sam3", max_instances: 5 });
      const sj = await poll<SearchResult>(searchJob.id, () => {});
      const insts = (sj.result?.instances ?? []).slice().sort((a, b) => b.score - a.score);
      if (!insts.length) {
        setPhase({ kind: "idle" });
        toast.error(`Couldn't find "${text}"`, { description: "Try different wording, e.g. 'the cyclist'." });
        return;
      }
      setFound({ searchJobId: searchJob.id, maskUrl: jobFileUrl(searchJob.id, insts[0].file), count: insts.length });
      setPhase({ kind: "idle" });
      toast.success(`Found "${text}"`, {
        description: insts.length > 1 ? `${insts.length} matches — preview the strongest below` : "Preview below — looks right? Remove it.",
      });
    } catch (e) {
      setPhase({ kind: "idle" });
      if (!cancelled.current) toast.error("Find failed", { description: (e as Error).message });
    }
  };

  // Refine: a rough brushed scribble → a tight SAM-HQ mask, which becomes the
  // removal source (so Remove erases the precise subject, not the scribble).
  const runRefine = async () => {
    const painter = painterRef?.current;
    const b64 = painter?.exportMaskBase64();
    if (!b64 || b64.length < 64 || (painter?.foregroundFraction() ?? 0) < 0.0005) {
      toast.error("Paint over the subject first", { description: "Then hit Refine to snap it tight." });
      return;
    }
    cancelled.current = false;
    try {
      setPhase({ kind: "refining" });
      const pj = await createPromptJob({ plate_id: plateId, painted_mask_png_b64: b64 });
      const res = await poll<PromptResult>(pj.id, () => {});
      const best = res.result?.best;
      if (!best) {
        setPhase({ kind: "idle" });
        toast.error("Refine produced no mask", { description: "Paint more clearly over the subject." });
        return;
      }
      // The tight mask becomes the removal source; consume the rough scribble.
      setFound({ searchJobId: pj.id, maskUrl: jobFileUrl(pj.id, best), count: 1 });
      painter?.clear();
      setPaintMode(false);
      setPhase({ kind: "idle" });
      toast.success("Refined to a tight mask", { description: "Preview below — looks right? Remove it." });
    } catch (e) {
      setPhase({ kind: "idle" });
      if (!cancelled.current) toast.error("Refine failed", { description: (e as Error).message });
    }
  };

  // Step 2 — track the subject (found or brushed) across the clip and erase it.
  const runRemove = async () => {
    if (!sequencePlateIds || !sequenceId) return;
    const text = subject.trim();
    // The mask: a brushed mask wins; otherwise the found subject.
    const painted = paintMode && painterRef?.current ? painterRef.current.exportMaskBase64() : null;
    const paintedFrac = paintMode && painterRef?.current ? painterRef.current.foregroundFraction() : 0;
    const hasPaint = Boolean(painted && painted.length > 64 && paintedFrac > 0.0005);
    if (!found && !hasPaint) {
      toast.error("Nothing to remove yet", {
        description: "Find a subject by name, or turn on the brush and paint the area to erase.",
      });
      return;
    }
    const label = hasPaint && !found ? "the brushed area" : `"${text}"`;
    const engine = resolveCleanEngine(engineChoice, text, sequencePlateIds.length);
    const ok = await confirmAction({
      title: `Remove ${label} across ${sequencePlateIds.length} frames?`,
      message: `Tracks it across the clip and erases it from every frame with ${ENGINE_LABEL[engine]}${engineChoice === "auto" ? " (auto-picked)" : ""}, then opens the result. Your original plates are kept.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    cancelled.current = false;
    try {
      const maskB64 = hasPaint ? painted! : await fetchMaskB64(found!.maskUrl);
      const frameIdx = sequencePlateIds.indexOf(plateId);
      const prop = await createPropagateJob({
        plate_ids: sequencePlateIds,
        keyframes: [{ frame_index: frameIdx < 0 ? 0 : frameIdx, mask_png_b64: maskB64 }],
      });
      setPhase({ kind: "tracking", jobId: prop.id });
      await poll<PropagateResult>(prop.id, setPropJob);
      setPropJob(null);
      const clean = await createCleanPlateJob({
        plate_ids: sequencePlateIds, mask_job_id: prop.id,
        engine,
        mask_dilation: dilation, fp16: false,
        // max_size is engine-specific: cap ProPainter at 1280 for speed/VRAM;
        // let VOID (672) and DiffuEraser (960) use their tuned handler defaults.
        ...(engine === "propainter" ? { max_size: 1280 } : {}),
      });
      // Hand off to the store + useJob: the clean-plate progress and result now
      // persist across tab switches and re-attach on remount. No manual poll.
      setRemoveCleanJobId(clean.id);
      setPhase({ kind: "idle" });
    } catch (e) {
      setPhase({ kind: "idle" });
      setPropJob(null);
      if (!cancelled.current) toast.error("Remove failed", { description: (e as Error).message });
    }
  };

  async function poll<T>(jobId: string, onUpdate: (j: JobInfo<T>) => void): Promise<JobInfo<T>> {
    // Resilient to transient tunnel/network hiccups: a single failed status
    // fetch must NOT kill a multi-minute inpaint that's still running on the
    // server. Tolerate a run of consecutive errors before giving up.
    let consecutiveErrors = 0;
    const MAX_ERRORS = 20; // ~30s of failed polls
    while (true) {
      await new Promise((r) => setTimeout(r, 1500));
      if (cancelled.current) throw new Error("cancelled");
      let j: JobInfo<T>;
      try {
        j = await getJob<T>(jobId);
        consecutiveErrors = 0;
      } catch (e) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_ERRORS) throw e;
        continue; // transient — keep polling, the job is still running server-side
      }
      onUpdate(j);
      if (j.status === "succeeded") return j;
      if (j.status === "failed") throw new Error(j.error ?? "Job failed");
    }
  }

  return (
    <div className="flex flex-col gap-5 p-4">
      <header>
        <h2 className="text-sm font-semibold text-zinc-100">Object removal</h2>
        <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
          Name a subject — it&apos;s found, tracked across the clip, and erased from
          every frame (inpaint) into a clean plate.
        </p>
      </header>

      {!isSequence ? (
        <EmptyHint title="Needs a frame sequence">
          Object removal runs across video frames. Open a sequence (or upload a
          video) to use it.
        </EmptyHint>
      ) : (
        <>
          <Section title="Subject to remove">
            <input
              value={subject}
              onChange={(e) => { setSubject(e.target.value); setFound(null); }}
              placeholder='e.g. "the person", "the car", "the logo"'
              disabled={busy}
              onKeyDown={(e) => { if (e.key === "Enter") runFind(); }}
              className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-amber-600 focus:outline-none disabled:opacity-50"
            />
            <div className="flex flex-wrap gap-1.5">
              {["the person", "the car", "the text"].map((s) => (
                <button key={s} onClick={() => { setSubject(s); setFound(null); }} disabled={busy}
                  className="rounded-full border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 text-[10.5px] text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200 disabled:opacity-50">
                  {s}
                </button>
              ))}
            </div>
          </Section>

          <Section title="Removal engine">
            <div className="grid grid-cols-4 gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
              {([
                ["auto", "Auto", "per shot"],
                ["fast", "Fast", "ProPainter"],
                ["quality", "Quality", "DiffuEraser"],
                ["physics", "Physics", "VOID"],
              ] as const).map(([id, lbl, sub]) => {
                const nFrames = sequencePlateIds?.length ?? 0;
                const gated = !engineSelectable(id, nFrames);
                const shortClip = id === "quality" && DIFFUERASER_READY && nFrames < DIFFUERASER_MIN_FRAMES;
                return (
                  <button
                    key={id}
                    onClick={() => !gated && setEngineChoice(id)}
                    disabled={busy || gated}
                    aria-pressed={engineChoice === id}
                    data-testid={`remove-engine-${id}`}
                    title={shortClip ? `Needs ≥ ${DIFFUERASER_MIN_FRAMES} frames` : gated ? "Engine unavailable" : undefined}
                    className={`flex flex-col items-center rounded px-1 py-1 transition-all disabled:cursor-not-allowed ${gated ? "opacity-40" : "disabled:opacity-50"} ${engineChoice === id && !gated ? "bg-amber-500/25 text-amber-100 shadow-inner shadow-black/40" : "text-zinc-500 hover:text-zinc-200"}`}
                  >
                    <span className="text-[11px] font-medium">{lbl}</span>
                    <span className="text-[8.5px] leading-tight text-zinc-500">{shortClip ? `≥${DIFFUERASER_MIN_FRAMES}f` : sub}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] leading-snug text-zinc-500">
              {engineChoice === "auto"
                ? "Routes people / locked-off shots to VOID (clean erase), everything else to ProPainter (fast)."
                : engineChoice === "physics"
                  ? "VOID — physics-aware; the only engine that erases locked-off human subjects cleanly. Slowest; caps at 197 frames."
                  : engineChoice === "quality"
                    ? `DiffuEraser — diffusion refine, cleaner texture than ProPainter. ~3× slower; needs ≥ ${DIFFUERASER_MIN_FRAMES} frames.`
                    : "ProPainter — fast optical-flow propagation. Best on parallax-rich shots."}
            </p>
          </Section>

          <Section title="Edge feather">
            <SliderInput label="Mask dilation" value={dilation} min={0} max={48} unit="px" onChange={setDilation} />
            <p className="text-[10px] leading-snug text-zinc-500">
              Grows the mask before inpainting — bump it up if a faint silhouette
              ghost remains around the removed subject.
            </p>
          </Section>

          {/* Brush — ALWAYS visible. Paint the exact area to erase, on its own
              or to refine what Find picked. A painted mask wins over the find. */}
          <Section title="Brush the area (optional)">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[11px] text-zinc-300">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" className="text-amber-300">
                  <path d="M2 14c1.5-.5 2-1.5 2-3 0-1 .8-2 2-2s2 1 2 2c0 2-2 3.5-6 3zM9 7l5-5M11 4l1 1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Paint mask
              </span>
              <button
                onClick={() => setPaintMode(!paintMode)}
                aria-pressed={paintMode}
                data-testid="remove-brush-toggle"
                className={`rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors ${paintMode ? "bg-amber-500/25 text-amber-100" : "border border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
              >
                {paintMode ? "On" : "Off"}
              </button>
            </div>
            {paintMode ? (
              <div className="mt-1 flex flex-col gap-2">
                <p className="text-[10px] leading-snug text-zinc-400">
                  Paint the area to <span className="text-amber-200">erase</span> right on the frame —
                  use it alone, or after Find to refine. A painted mask wins over the text find.
                </p>
                <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
                  {(["paint", "erase"] as const).map((k) => (
                    <button
                      key={k}
                      onClick={() => setBrushKind(k)}
                      className={`flex-1 rounded px-2 py-1 text-[11px] font-medium capitalize transition-all ${brushKind === k ? "bg-zinc-800 text-zinc-100 shadow-inner shadow-black/40" : "text-zinc-500 hover:text-zinc-200"}`}
                    >
                      {k}
                    </button>
                  ))}
                </div>
                <SliderInput label="Brush size" value={brushSize} min={2} max={200} unit="px" onChange={setBrushSize} />
                <div className="grid grid-cols-2 gap-1.5">
                  <button onClick={() => painterRef?.current?.undo()}
                    className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800">
                    Undo
                  </button>
                  <button onClick={() => painterRef?.current?.clear()}
                    className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 transition-colors hover:border-red-700 hover:bg-red-950/30 hover:text-red-300">
                    Clear
                  </button>
                </div>
                {/* Rough scribble → tight SAM-HQ mask. The precise way to brush. */}
                <button
                  onClick={runRefine}
                  disabled={busy}
                  data-testid="remove-refine"
                  className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-amber-600/60 bg-amber-900/30 text-[11.5px] font-medium text-amber-100 transition-colors hover:border-amber-400 hover:bg-amber-900/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M8 1.5l1.6 4 4 .3-3.1 2.6 1 4-3.5-2.2L4 14l1-4L2 7.4l4-.3L8 1.5z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" /></svg>
                  {phase.kind === "refining" ? "Refining…" : "Refine → tight mask"}
                </button>
                <p className="text-[9.5px] leading-snug text-zinc-500">
                  Roughly scribble over the subject, then Refine — SAM snaps it to the exact edges.
                </p>
              </div>
            ) : (
              <p className="text-[10px] leading-snug text-zinc-500">
                Turn on to paint exactly what to remove — handy when Find grabs too much, misses a bit, or you&apos;d rather skip naming it.
              </p>
            )}
          </Section>

          <Section title="Run">
            {found ? (
              <div className="flex flex-col gap-2">
                {/* Preview: what the tool found, on the actual frame. */}
                <div className="relative overflow-hidden rounded-lg border border-amber-700/40 bg-zinc-950">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={corsUrl(plateUrl(plateId))} alt="" aria-hidden crossOrigin="anonymous" className="block w-full opacity-50" />
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={corsUrl(found.maskUrl)} alt="found subject" crossOrigin="anonymous"
                    className="absolute inset-0 h-full w-full object-contain mix-blend-screen"
                    style={{ filter: "drop-shadow(0 0 1px rgb(251 191 36)) saturate(0)" }} />
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-200">
                    found: {subject.trim()}{found.count > 1 ? ` (1 of ${found.count})` : ""}
                  </span>
                </div>
                <p className="text-[10px] leading-snug text-zinc-500">
                  This is what will be removed. Looks right? Remove it. Otherwise refine
                  it with the brush above, or change the wording and Find again.
                </p>
                <div className="grid grid-cols-[auto_1fr] gap-1.5">
                  <button onClick={() => setFound(null)} disabled={busy}
                    className="rounded-md border border-zinc-800 bg-zinc-900 px-3 text-[12px] text-zinc-300 transition-colors hover:border-zinc-600 disabled:opacity-50">
                    Re-find
                  </button>
                  <button onClick={runRemove} disabled={busy} data-testid="remove-run"
                    className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-amber-400 to-amber-500 px-3 text-[13px] font-semibold text-amber-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-amber-300 hover:to-amber-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none">
                    <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-amber-950 group-disabled:bg-zinc-600" />
                    {phase.kind === "tracking" ? `Tracking ${sequencePlateIds!.length}…`
                      : cleanRunning ? "Erasing (~2 min)…"
                      : `Remove · ${sequencePlateIds!.length} frames`}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <button
                  onClick={runFind}
                  disabled={busy || !subject.trim()}
                  data-testid="remove-find"
                  className="flex h-9 w-full items-center justify-center rounded-md border border-amber-700/60 bg-amber-900/30 px-3 text-[13px] font-semibold text-amber-200 transition-colors hover:border-amber-500 hover:bg-amber-900/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {phase.kind === "finding" ? "Finding subject…" : "Find subject"}
                </button>
                {paintMode && (
                  <button
                    onClick={runRemove}
                    disabled={busy}
                    data-testid="remove-run-painted"
                    className="group relative flex h-9 items-center justify-center rounded-md bg-gradient-to-b from-amber-400 to-amber-500 px-3 text-[13px] font-semibold text-amber-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_0_rgba(0,0,0,0.2)] transition-all hover:from-amber-300 hover:to-amber-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
                  >
                    <span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-amber-950 group-disabled:bg-zinc-600" />
                    {phase.kind === "tracking" ? `Tracking ${sequencePlateIds!.length}…`
                      : cleanRunning ? "Erasing (~2 min)…"
                      : `Remove brushed area · ${sequencePlateIds!.length} frames`}
                  </button>
                )}
              </div>
            )}
            {busy && (
              <div className="mt-2 flex flex-col gap-2 rounded-md border border-amber-700/40 bg-amber-950/20 p-2.5">
                <div className="flex items-center gap-2 text-[11.5px] font-medium text-amber-100">
                  {/* Always-visible spinner so activity is obvious even in the
                      brief windows where the job-status poll hasn't returned. */}
                  <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-amber-500/30 border-t-amber-300" />
                  {phase.kind === "finding" ? "Finding the subject…"
                    : phase.kind === "refining" ? "Refining to a tight mask…"
                    : phase.kind === "tracking" ? `Tracking the subject across ${sequencePlateIds!.length} frames…`
                    : `Erasing — inpainting ${sequencePlateIds!.length} frames (can take a couple minutes)…`}
                </div>
                <JobProgress
                  job={(cleanRunning ? (cleanData as unknown as JobInfo<PropagateResult>) : propJob) ?? undefined}
                  submitting={phase.kind === "finding" || phase.kind === "refining"}
                  expectedSeconds={cleanRunning ? 120 + (sequencePlateIds!.length * 0.3) : 30 + sequencePlateIds!.length * 1.5}
                  warmupLabel={cleanRunning ? "Inpainting (RAFT + flow + transformer)" : "Loading models · ~30 s on cold GPU"}
                />
                <p className="text-[10px] leading-snug text-amber-200/70">
                  You can switch tabs — it keeps running and the clean plate appears here when done.
                </p>
              </div>
            )}
          </Section>

          {(cleanRunning || cleanDone || cleanFailed) && (
            <Section
              title="Clean plate"
              right={
                <button
                  onClick={clearResult}
                  className="text-[10px] uppercase tracking-wider text-zinc-500 hover:text-red-400"
                >
                  Clear
                </button>
              }
            >
              {cleanDone && resultVideo ? (
                // eslint-disable-next-line jsx-a11y/media-has-caption
                <video src={resultVideo} controls loop muted crossOrigin="anonymous"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950" />
              ) : cleanFailed ? (
                <p className="rounded-md border border-red-900/50 bg-red-950/30 px-2 py-2 text-[11px] text-red-300">
                  {cleanData?.error ?? "Removal failed."} — Clear and try again.
                </p>
              ) : (
                <p className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-2 text-[11px] text-zinc-400">
                  Erasing across {sequencePlateIds!.length} frames… you can switch tabs — the
                  result will be here when you come back.
                </p>
              )}
              {cleanDone && (
                <button
                  onClick={() => sequenceId && router.push(`/erase/${encodeURIComponent(sequenceId)}`)}
                  className="flex h-8 items-center justify-center rounded-md border border-amber-700/60 bg-amber-900/20 text-[12px] font-medium text-amber-200 transition-colors hover:border-amber-500 hover:bg-amber-900/40"
                >
                  Open full result →
                </button>
              )}
            </Section>
          )}
        </>
      )}
    </div>
  );
}

async function fetchMaskB64(url: string): Promise<string> {
  const res = await fetch(url, { cache: "reload" });
  if (!res.ok) throw new Error(`mask fetch ${res.status}`);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = r.result as string;
      const c = s.indexOf(",");
      resolve(c >= 0 ? s.slice(c + 1) : s);
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
