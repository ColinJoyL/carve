"use client";

import {
  applyBlueprint,
  createAutoJob,
  createPromptJob,
  createPropagateJob,
  createSearchJob,
  getApplyStatus,
  getJob,
  jobFileUrl,
  qcRecipe,
  refineFromPropagate,
  sequenceExportUrl,
  type AutoResult,
  type JobInfo,
  type PromptResult,
  type PropagateResult,
  type QCResult,
  type SearchResult,
  type SequenceMeta,
} from "@/lib/api";

import type { BulkRecipe } from "./BulkBuilder";

/** Per-row run state surfaced to the UI. The runner emits these via the
 *  onStatus callback so BulkBuilder can render a spinner + sub-stage label
 *  without having to know the order of API calls. */
export type RecipeStage =
  | { kind: "queued" }
  | { kind: "subject"; pct?: number }
  | { kind: "encoding" }
  | { kind: "propagating"; jobId: string }
  | { kind: "matting"; applyId: string; done?: number; total?: number }
  | { kind: "qc"; applyId: string }
  | { kind: "done"; downloads: DownloadLink[]; qc?: QCResult }
  | { kind: "failed"; message: string }
  | { kind: "skipped"; message: string };

export interface DownloadLink {
  label: string;
  url: string;
  /** Suggested basename for the file the browser saves. Used as the
   *  `download` attribute on the anchor and as the target filename when
   *  the folder-picker path writes via FileSystemDirectoryHandle. */
  filename: string;
}

export interface RunOptions {
  projectId: string;
  /** Picks the engine + edge for the refine step when both outputs are
   *  ticked. Soft matte takes priority; hard mask collapses to pymatting at
   *  edge=0. The mutex is documented in the row hint. */
  signal?: AbortSignal;
  /** Surfaces non-fatal warnings (e.g. low keyframe coverage) the UI should
   *  render alongside the row's stage chip. The runner keeps going — these
   *  are advisory, not stops. */
  onWarning?: (message: string) => void;
}

/** Coverage threshold below which we flag the keyframe to the user. 0.30
 *  catches the 8217123-style dropout (subject mask spans a wide bbox but
 *  fills <30% of it because the torso is missing). Mature masks land at
 *  0.45–0.65; below 0.30 the propagate step is gambling on noise. */
const LOW_COVERAGE_FILL_RATIO = 0.30;

const POLL_MS = 1500;

/** Fetch any image URL and return its base64 body without the data: prefix.
 *  Copied from SequenceTrack with a one-shot retry to survive tunnel
 *  blips during the mask handoff between subject and propagate. */
async function fetchAsBase64Png(url: string): Promise<string> {
  const tryOnce = async (): Promise<string> => {
    const res = await fetch(url, { cache: "reload" });
    if (!res.ok) {
      throw new Error(`mask fetch ${res.status} ${res.statusText}`);
    }
    const blob = await res.blob();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  };
  try {
    return await tryOnce();
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    await new Promise((r) => setTimeout(r, 600));
    return tryOnce();
  }
}

/** Decode a base64 PNG mask and report how compactly the foreground fills
 *  its own bounding box. A "good" subject mask is contiguous: fill ratio
 *  sits in the 0.45–0.7 band. A "dropout" mask (e.g. yellow torso fading
 *  into a blown window — see the 8217123 comparison run) spans the full
 *  body bbox but leaves a hole in the middle, so the ratio collapses.
 *  Returns null in SSR / decode failure so callers can fall back silently. */
async function measureMaskCoverage(
  b64: string,
): Promise<{ fillRatio: number; coveragePct: number } | null> {
  if (typeof document === "undefined") return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (!w || !h) {
        resolve(null);
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, w, h).data;
      let covered = 0;
      let minX = w;
      let minY = h;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (data[i] > 127) {
            covered++;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (covered === 0 || maxX < 0) {
        resolve({ fillRatio: 0, coveragePct: 0 });
        return;
      }
      const bboxArea = (maxX - minX + 1) * (maxY - minY + 1);
      resolve({
        fillRatio: covered / bboxArea,
        coveragePct: covered / (w * h),
      });
    };
    img.onerror = () => resolve(null);
    img.src = `data:image/png;base64,${b64}`;
  });
}

async function pollJob<T>(
  jobId: string,
  signal: AbortSignal | undefined,
  label: string,
): Promise<JobInfo<T>> {
  while (true) {
    if (signal?.aborted) throw new Error("Cancelled");
    await new Promise((r) => setTimeout(r, POLL_MS));
    const j = await getJob<T>(jobId);
    if (j.status === "succeeded") return j;
    if (j.status === "failed") {
      throw new Error(j.error ?? `${label} failed`);
    }
  }
}

/** Resolve the keyframe subject mask URL based on the recipe's
 *  subjectMethod. Returns the absolute URL of a PNG mask the propagate
 *  endpoint can keyframe on.
 *
 *  - search: createSearchJob → instance[0].file (highest score)
 *  - prompt: createPromptJob → best.png
 *  - auto:   the recipe must carry an `autoLayerId`; we run createAutoJob
 *            and pick the layer whose id matches. If the user hasn't
 *            picked yet we throw a friendly skip so the row marks
 *            "skipped" instead of failing the whole queue.
 */
async function resolveSubjectMask(
  recipe: BulkRecipe,
  seq: SequenceMeta,
  signal: AbortSignal | undefined,
): Promise<{ jobId: string; maskUrl: string }> {
  const keyframe = seq.plates[Math.min(recipe.keyframeIndex, seq.plates.length - 1)];
  const plateId = keyframe.id;

  if (recipe.subjectMethod === "search") {
    if (!recipe.searchText.trim()) {
      throw new Error("Search method needs a text prompt — add one before queueing.");
    }
    const job = await createSearchJob({ plate_id: plateId, text: recipe.searchText.trim() });
    const done = await pollJob<SearchResult>(job.id, signal, "Search");
    const inst = done.result?.instances?.[0];
    if (!inst) {
      throw new Error("Search returned no instances — refine the prompt.");
    }
    return { jobId: job.id, maskUrl: jobFileUrl(job.id, inst.file) };
  }

  if (recipe.subjectMethod === "prompt") {
    if (!recipe.promptPoints.length) {
      throw new Error("Prompt method needs at least one point — click on the keyframe.");
    }
    const job = await createPromptJob({
      plate_id: plateId,
      points: recipe.promptPoints,
      multimask: true,
    });
    const done = await pollJob<PromptResult>(job.id, signal, "Prompt");
    const best = done.result?.candidates?.[done.result.best_index];
    if (!best) {
      throw new Error("Prompt returned no candidates — try different points.");
    }
    return { jobId: job.id, maskUrl: jobFileUrl(job.id, best.file) };
  }

  // auto
  const job = await createAutoJob({ plate_id: plateId });
  const done = await pollJob<AutoResult>(job.id, signal, "Auto");
  const layers = done.result?.layers ?? [];
  if (!layers.length) {
    throw new Error("Auto multi-ID returned no layers — try a different keyframe.");
  }
  if (recipe.autoLayerId == null) {
    throw new Error("Auto method needs a picked layer — expand the row, run preview, click a layer.");
  }
  const picked = layers.find((l) => l.id === recipe.autoLayerId);
  if (!picked) {
    throw new Error(`Picked layer ${recipe.autoLayerId} isn't in the latest auto result.`);
  }
  return { jobId: job.id, maskUrl: jobFileUrl(job.id, picked.file) };
}

/** Run a single recipe end-to-end. Reports progress via onStatus; returns
 *  when the row is in a terminal state (done/failed/skipped). Errors are
 *  caught and reported as `failed` stages so one bad row doesn't break the
 *  rest of the queue. */
export async function runRecipe(
  recipe: BulkRecipe,
  seq: SequenceMeta,
  opts: RunOptions,
  onStatus: (stage: RecipeStage) => void,
): Promise<void> {
  try {
    if (!recipe.outputs.hardMask && !recipe.outputs.softMatte) {
      onStatus({
        kind: "skipped",
        message: "No outputs ticked — tick hard mask or soft matte to queue.",
      });
      return;
    }

    // Decide refine engine up front: soft matte wins over hard mask (it's
    // the superset deliverable). Hard-only collapses to pymatting with a
    // thin trimap border (edge=1 → 3-pixel kernel after derive_trimap's
    // `max(3, k|1)`), which yields a near-binary alpha exportable through
    // /export?kind=matte. Must be ≥1 — the backend's _RefineRequest schema
    // rejects edge_thickness=0.
    const useSoft = recipe.outputs.softMatte;
    const engine = useSoft ? recipe.matteEngine : "pymatting";
    const edge = useSoft ? 15 : 1;

    let apply: { id: string };

    if (engine === "birefnet") {
      // BiRefNet finds the subject per-frame independently — no keyframe
      // tracking. Skip the search/propagate steps and fan out matte jobs
      // directly via applyBlueprint, same as MatteSequenceApply does for
      // this engine.
      onStatus({ kind: "matting", applyId: "" });
      apply = await applyBlueprint(
        seq.id,
        [{ op: "matte", params: { engine: "birefnet" } }],
        undefined,
        opts.projectId,
      );
    } else {
      onStatus({ kind: "subject" });
      const { maskUrl } = await resolveSubjectMask(recipe, seq, opts.signal);

      onStatus({ kind: "encoding" });
      const maskB64 = await fetchAsBase64Png(maskUrl);
      // Measure compactness *before* propagate. If the subject mask is
      // fragmented (full-body bbox, half-empty interior) the track will
      // happily latch onto that gap and propagate a hole — better to warn
      // the artist now while they can pick a different keyframe.
      const coverage = await measureMaskCoverage(maskB64);
      if (coverage && coverage.fillRatio < LOW_COVERAGE_FILL_RATIO) {
        opts.onWarning?.(
          `Keyframe mask fills only ${Math.round(coverage.fillRatio * 100)}% of its bounding box ` +
            `(covers ${(coverage.coveragePct * 100).toFixed(1)}% of frame). ` +
            `Try a different keyframe or subject method — propagate may carry the dropout forward.`,
        );
      }
      const frameIdx = Math.min(recipe.keyframeIndex, seq.plates.length - 1);

      const propJob = await createPropagateJob({
        plate_ids: seq.plates.map((p) => p.id),
        keyframes: [{ frame_index: frameIdx, mask_png_b64: maskB64 }],
      });
      onStatus({ kind: "propagating", jobId: propJob.id });
      await pollJob<PropagateResult>(propJob.id, opts.signal, "Propagate");

      apply = await refineFromPropagate(
        seq.id,
        propJob.id,
        engine as "pymatting" | "vitmatte",
        edge,
        opts.projectId,
      );
    }
    onStatus({ kind: "matting", applyId: apply.id });

    // Poll apply status until all children land. Surfaces per-frame
    // progress so the row's chip shows "matting · 7/24".
    while (true) {
      if (opts.signal?.aborted) throw new Error("Cancelled");
      await new Promise((r) => setTimeout(r, POLL_MS));
      const s = await getApplyStatus(apply.id);
      onStatus({
        kind: "matting",
        applyId: apply.id,
        done: s.succeeded + s.failed,
        total: s.total,
      });
      if (s.pending === 0 && s.running === 0) {
        if (s.failed > 0) {
          throw new Error(`${s.failed}/${s.total} frames failed during refine.`);
        }
        break;
      }
    }

    const downloads: DownloadLink[] = [];
    const wantPng = recipe.exportFormats.png;
    const wantExr = recipe.exportFormats.exr;
    const kindSlug = useSoft ? "soft-matte" : "hard-mask";
    const safeSeq = seq.id.replace(/[^A-Za-z0-9._-]/g, "_");
    const pushDownload = (format: "png" | "exr") => {
      downloads.push({
        label: `${useSoft ? "soft matte" : "hard mask"} · ${format.toUpperCase()}`,
        url: sequenceExportUrl(seq.id, "matte", format, 4, opts.projectId),
        filename: `${safeSeq}-${kindSlug}-${format}.zip`,
      });
    };
    if (wantPng) pushDownload("png");
    if (wantExr) pushDownload("exr");
    if (downloads.length === 0) {
      // Default to PNG if user un-ticked both formats — better than
      // running a refine for nothing.
      pushDownload("png");
    }

    // Best-effort Gemini QC over the finished apply. Failures here must
    // NOT mark the recipe as failed — the matte is already in the user's
    // hands; QC is advisory. A 503 from the server (no GEMINI_API_KEY)
    // lands as a silent no-op too.
    let qc: QCResult | undefined;
    try {
      onStatus({ kind: "qc", applyId: apply.id });
      const intent = recipe.searchText.trim() || "the matted subject";
      qc = await qcRecipe(apply.id, intent);
    } catch {
      qc = undefined;
    }

    onStatus({ kind: "done", downloads, qc });
  } catch (err) {
    onStatus({
      kind: "failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Drive the runner across multiple recipes serially. Returns after every
 *  recipe reaches a terminal stage. The signal aborts the active recipe
 *  AND prevents subsequent ones from starting. */
export async function runRecipesSerially(
  jobs: Array<{ recipe: BulkRecipe; seq: SequenceMeta }>,
  opts: RunOptions,
  onStageFor: (sequenceId: string, stage: RecipeStage) => void,
  onWarningFor?: (sequenceId: string, message: string) => void,
): Promise<void> {
  for (const { recipe, seq } of jobs) {
    if (opts.signal?.aborted) {
      onStageFor(seq.id, {
        kind: "skipped",
        message: "Queue stopped before this row started.",
      });
      continue;
    }
    const perRowOpts: RunOptions = {
      ...opts,
      onWarning: onWarningFor ? (msg) => onWarningFor(seq.id, msg) : opts.onWarning,
    };
    await runRecipe(recipe, seq, perRowOpts, (stage) => onStageFor(seq.id, stage));
  }
}
