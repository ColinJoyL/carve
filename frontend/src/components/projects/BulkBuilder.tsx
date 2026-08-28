"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  createAutoJob,
  getJob,
  jobFileUrl,
  plateUrl,
  type AutoLayer,
  type AutoResult,
  type MatteEngine,
  type ProjectDetail,
  type PromptPoint,
  type SequenceMeta,
} from "@/lib/api";

import {
  runRecipesSerially,
  type DownloadLink,
  type RecipeStage,
} from "./bulkRunner";

/**
 * BulkBuilder — Batch mode's main surface.
 *
 * v1: artists tick sequences, fill out per-sequence recipes (subject method
 * + outputs + formats), then hit Queue. The runner submits each row's
 * pipeline serially (search/prompt/auto → SAM 2 propagate → refine →
 * download links).
 *
 * Why a separate component (not inlined in page.tsx):
 *   • Mounts only when bulk toggle is on — zero render cost when off.
 *   • Keeps the interactive page.tsx untouched, so any regression in
 *     bulk mode can't bleed into the existing 3-rail render path.
 */

export interface BulkRecipe {
  sequenceId: string;
  enabled: boolean;
  keyframeIndex: number;
  subjectMethod: "auto" | "prompt" | "search";
  /** Picked layer id from Auto multi-ID. Null until artist picks one. */
  autoLayerId: number | null;
  promptPoints: PromptPoint[];
  searchText: string;
  outputs: {
    hardMask: boolean;
    softMatte: boolean;
  };
  matteEngine: MatteEngine;
  exportFormats: {
    png: boolean;
    exr: boolean;
  };
  status: "pending" | "running" | "done" | "failed";
}

interface Props {
  project: ProjectDetail;
  onExitBulk?: () => void;
}

export default function BulkBuilder({ project, onExitBulk }: Props) {
  const sequences = project.sequences;
  const [recipes, setRecipes] = useState<Record<string, BulkRecipe>>(() => {
    const out: Record<string, BulkRecipe> = {};
    for (const s of sequences) out[s.id] = makeDefaultRecipe(s.id);
    return out;
  });
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [stages, setStages] = useState<Record<string, RecipeStage>>({});
  // Non-fatal advisories from the runner (e.g. low keyframe coverage). Sticky
  // across stages — once raised, they stay until the row is re-queued so the
  // artist still sees the warning under the final "done" chip.
  const [warnings, setWarnings] = useState<Record<string, string[]>>({});
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Reseed recipes if the project's sequence list changes underneath us
  // (e.g. user adds frames in Interactive then flips back). Only fills in
  // missing rows — preserves user edits to existing rows.
  useEffect(() => {
    setRecipes((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const s of sequences) {
        if (!next[s.id]) {
          next[s.id] = makeDefaultRecipe(s.id);
          changed = true;
        }
      }
      // Drop recipes whose sequences disappeared.
      for (const id of Object.keys(next)) {
        if (!sequences.find((s) => s.id === id)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [sequences]);

  const updateRecipe = (id: string, patch: Partial<BulkRecipe>) => {
    setRecipes((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  };

  const selectedCount = useMemo(
    () => Object.values(recipes).filter((r) => r.enabled).length,
    [recipes],
  );

  const allEnabled = selectedCount === sequences.length && sequences.length > 0;
  const someEnabled = selectedCount > 0 && !allEnabled;

  const toggleAll = (on: boolean) => {
    setRecipes((prev) => {
      const next: typeof prev = {};
      for (const [k, r] of Object.entries(prev)) next[k] = { ...r, enabled: on };
      return next;
    });
  };

  const onQueue = async () => {
    const jobs = sequences
      .filter((s) => recipes[s.id]?.enabled)
      .map((s) => ({ recipe: recipes[s.id], seq: s }));
    if (jobs.length === 0) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setStages((prev) => {
      const next = { ...prev };
      for (const { seq } of jobs) next[seq.id] = { kind: "queued" };
      return next;
    });
    // Clear warnings for the rows we're re-queueing so stale advisories
    // from a prior run don't shadow the new attempt.
    setWarnings((prev) => {
      const next = { ...prev };
      for (const { seq } of jobs) delete next[seq.id];
      return next;
    });
    await runRecipesSerially(
      jobs,
      { projectId: project.id, signal: ac.signal },
      (seqId, stage) => setStages((prev) => ({ ...prev, [seqId]: stage })),
      (seqId, message) =>
        setWarnings((prev) => ({
          ...prev,
          [seqId]: [...(prev[seqId] ?? []), message],
        })),
    );
    abortRef.current = null;
    setRunning(false);
  };

  const onStop = () => {
    abortRef.current?.abort();
  };

  // Aggregate every finished row's downloads so the footer can hand them
  // off to the OS folder picker in one batch.
  const completedDownloads = useMemo(() => {
    const out: { seqId: string; links: DownloadLink[] }[] = [];
    for (const seq of sequences) {
      const st = stages[seq.id];
      if (st?.kind === "done" && st.downloads.length > 0) {
        out.push({ seqId: seq.id, links: st.downloads });
      }
    }
    return out;
  }, [sequences, stages]);

  const totalDownloadCount = useMemo(
    () => completedDownloads.reduce((n, r) => n + r.links.length, 0),
    [completedDownloads],
  );

  const [downloading, setDownloading] = useState(false);

  const onDownloadAll = async () => {
    if (totalDownloadCount === 0) return;
    setDownloading(true);
    try {
      await saveAllToFolder(completedDownloads);
    } catch (err) {
      // AbortError = user dismissed the folder picker; silent no-op.
      if ((err as DOMException)?.name !== "AbortError") {
        toast.error("Download failed", {
          description: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setDownloading(false);
    }
  };

  if (sequences.length === 0) {
    return (
      <section className="flex flex-1 items-center justify-center bg-zinc-950 p-8">
        <div className="flex max-w-md flex-col items-center gap-4 text-center">
          <p className="text-[13px] leading-snug text-zinc-400">
            This project has no sequences yet. Switch to Interactive to add
            frames or a video to the Library, then come back here to queue
            recipes across all of them at once.
          </p>
          {onExitBulk && (
            <button
              type="button"
              onClick={onExitBulk}
              className="rounded-md border border-emerald-700/50 bg-emerald-900/30 px-3 py-1.5 text-[12px] font-medium text-emerald-200 hover:border-emerald-500 hover:bg-emerald-900/50"
            >
              Switch to Interactive →
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-1 flex-col bg-zinc-950">
      <header className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-2.5">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Batch mode</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Configure a recipe per sequence, tick what you want to run, then
            Queue. Each row runs serially on the GPU: subject keyframe → SAM 2
            track → refine → exportable per-frame outputs.
          </p>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-zinc-400">
          <span className="font-mono">
            {selectedCount} / {sequences.length} selected
          </span>
        </div>
      </header>

      <div className="flex flex-1 flex-col overflow-y-auto">
        <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-zinc-800 bg-zinc-950/90 px-4 py-2 backdrop-blur-sm">
          <label className="flex items-center gap-2 text-[11px] text-zinc-300">
            <input
              type="checkbox"
              checked={allEnabled}
              ref={(el) => {
                if (el) el.indeterminate = someEnabled;
              }}
              onChange={(e) => toggleAll(e.target.checked)}
              disabled={running}
              className="h-3.5 w-3.5 accent-emerald-500"
            />
            <span className="font-mono text-[10.5px] uppercase tracking-wider text-zinc-500">
              Select all
            </span>
          </label>
          <span className="ml-auto text-[10.5px] text-zinc-600">
            Click a row to edit its recipe. Defaults: search · soft matte ·
            vitmatte · PNG+EXR.
          </span>
        </div>

        <ul className="flex flex-col divide-y divide-zinc-800/80">
          {sequences.map((seq) => {
            const recipe = recipes[seq.id];
            if (!recipe) return null;
            const isExpanded = expandedId === seq.id;
            return (
              <RecipeRow
                key={seq.id}
                seq={seq}
                recipe={recipe}
                stage={stages[seq.id]}
                warnings={warnings[seq.id]}
                expanded={isExpanded}
                disabled={running}
                onToggleExpand={() =>
                  setExpandedId((cur) => (cur === seq.id ? null : seq.id))
                }
                onPatch={(patch) => updateRecipe(seq.id, patch)}
              />
            );
          })}
        </ul>

        <footer className="sticky bottom-0 z-10 flex items-center justify-between gap-3 border-t border-zinc-800 bg-zinc-950/95 px-4 py-3 backdrop-blur-sm">
          <p className="text-[11px] leading-snug text-zinc-500">
            Soft matte supersedes hard mask when both are ticked. ViTMatte
            and pymatting use the SAM 2 track; BiRefNet finds the subject
            per-frame independently and ignores the subject method.
          </p>
          <div className="flex items-center gap-2">
            {totalDownloadCount > 0 && !running && (
              <button
                type="button"
                onClick={onDownloadAll}
                disabled={downloading}
                title={
                  supportsDirectoryPicker()
                    ? "Pick a folder; every finished sequence's zips land inside a timestamped subfolder."
                    : "Browser doesn't support the folder picker — zips will fall back to your default Downloads folder, one click each."
                }
                className="rounded-md border border-sky-700/60 bg-sky-900/30 px-3 py-1.5 text-[12px] font-medium text-sky-200 hover:border-sky-500 hover:bg-sky-900/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {downloading
                  ? "Saving…"
                  : `Download all (${totalDownloadCount}) →`}
              </button>
            )}
            {running ? (
              <button
                type="button"
                onClick={onStop}
                className="rounded-md border border-amber-700/60 bg-amber-900/30 px-3 py-1.5 text-[12px] font-medium text-amber-100 hover:border-amber-500 hover:bg-amber-900/50"
              >
                Stop queue
              </button>
            ) : (
              <button
                type="button"
                onClick={onQueue}
                disabled={selectedCount === 0}
                className="rounded-md border border-emerald-700/60 bg-emerald-900/30 px-3 py-1.5 text-[12px] font-medium text-emerald-200 hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Queue {selectedCount || "0"} selected
              </button>
            )}
          </div>
        </footer>
      </div>
    </section>
  );
}

function RecipeRow({
  seq,
  recipe,
  stage,
  warnings,
  expanded,
  disabled,
  onToggleExpand,
  onPatch,
}: {
  seq: SequenceMeta;
  recipe: BulkRecipe;
  stage: RecipeStage | undefined;
  warnings: string[] | undefined;
  expanded: boolean;
  disabled: boolean;
  onToggleExpand: () => void;
  onPatch: (patch: Partial<BulkRecipe>) => void;
}) {
  const keyframe = seq.plates[Math.min(recipe.keyframeIndex, seq.plates.length - 1)];
  const summaryChips: string[] = [];
  summaryChips.push(recipe.subjectMethod);
  if (recipe.outputs.hardMask) summaryChips.push("mask");
  if (recipe.outputs.softMatte) summaryChips.push(`matte · ${recipe.matteEngine}`);
  const fmts: string[] = [];
  if (recipe.exportFormats.png) fmts.push("PNG");
  if (recipe.exportFormats.exr) fmts.push("EXR");
  if (fmts.length > 0) summaryChips.push(fmts.join("+"));

  return (
    <li className={`group ${recipe.enabled ? "bg-zinc-900/30" : "bg-zinc-950"}`}>
      <div className="flex items-center gap-3 px-4 py-2">
        <input
          type="checkbox"
          checked={recipe.enabled}
          onChange={(e) => onPatch({ enabled: e.target.checked })}
          aria-label={`include ${seq.id} in queue`}
          disabled={disabled}
          onClick={(e) => e.stopPropagation()}
          className="h-3.5 w-3.5 shrink-0 accent-emerald-500"
        />
        <button
          type="button"
          onClick={onToggleExpand}
          className="flex flex-1 items-center gap-3 text-left"
          aria-expanded={expanded}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={plateUrl(keyframe.id)}
            alt=""
            crossOrigin="anonymous"
            className="h-9 w-14 shrink-0 rounded border border-zinc-800 bg-zinc-950 object-cover"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12px] font-medium text-zinc-100">
              {seq.id}
            </p>
            <p className="text-[10.5px] text-zinc-500">
              {seq.n_frames} frames · keyframe {recipe.keyframeIndex + 1}
            </p>
          </div>
          <StageBadge stage={stage} />
          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
            {summaryChips.map((c) => (
              <span
                key={c}
                className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300"
              >
                {c}
              </span>
            ))}
          </div>
          <span
            aria-hidden
            className={`shrink-0 text-zinc-500 transition-transform ${expanded ? "rotate-90 text-emerald-400" : ""}`}
          >
            ▸
          </span>
        </button>
      </div>

      {expanded && (
        <div className="border-t border-zinc-800/80 bg-zinc-950 px-4 py-3">
          <RecipeEditor seq={seq} recipe={recipe} onPatch={onPatch} disabled={disabled} />
        </div>
      )}
      {warnings && warnings.length > 0 && (
        <ul
          className="border-t border-amber-900/40 bg-amber-950/15 px-4 py-1.5"
          aria-label="row warnings"
        >
          {warnings.map((msg, i) => (
            <li
              key={`${i}-${msg.slice(0, 24)}`}
              className="text-[11px] leading-snug text-amber-200/90"
            >
              ⚠ {msg}
            </li>
          ))}
        </ul>
      )}
      {stage?.kind === "done" && stage.downloads.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-emerald-900/40 bg-emerald-950/20 px-4 py-2">
          <span className="font-mono text-[10.5px] uppercase tracking-wider text-emerald-300/80">
            Downloads
          </span>
          {stage.downloads.map((d) => (
            <a
              key={d.label}
              href={d.url}
              download={d.filename}
              className="rounded border border-emerald-700/60 bg-emerald-900/30 px-2 py-0.5 text-[10.5px] text-emerald-200 hover:border-emerald-500 hover:bg-emerald-900/50"
            >
              {d.label} ↓
            </a>
          ))}
          {stage.qc && <QCChip qc={stage.qc} />}
        </div>
      )}
      {stage?.kind === "failed" && (
        <p className="border-t border-rose-900/40 bg-rose-950/20 px-4 py-1.5 text-[11px] text-rose-200">
          Failed: {stage.message}
        </p>
      )}
      {stage?.kind === "skipped" && (
        <p className="border-t border-amber-900/40 bg-amber-950/20 px-4 py-1.5 text-[11px] text-amber-200">
          Skipped: {stage.message}
        </p>
      )}
    </li>
  );
}

function StageBadge({ stage }: { stage: RecipeStage | undefined }) {
  if (!stage || stage.kind === "queued") return null;
  if (stage.kind === "done") {
    return (
      <span className="rounded bg-emerald-900/40 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200">
        done
      </span>
    );
  }
  if (stage.kind === "failed") {
    return (
      <span className="rounded bg-rose-900/40 px-1.5 py-0.5 font-mono text-[10px] text-rose-200">
        failed
      </span>
    );
  }
  if (stage.kind === "skipped") {
    return (
      <span className="rounded bg-amber-900/40 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
        skipped
      </span>
    );
  }
  let label: string;
  if (stage.kind === "subject") label = "subject…";
  else if (stage.kind === "encoding") label = "encoding…";
  else if (stage.kind === "propagating") label = "tracking…";
  else if (stage.kind === "qc") label = "QC…";
  else label = stage.total ? `matting ${stage.done ?? 0}/${stage.total}` : "matting…";
  return (
    <span className="rounded bg-emerald-900/30 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200">
      {label}
    </span>
  );
}

function QCChip({ qc }: { qc: { verdict: string; reason: string } }) {
  // Three tones to match the verdict ladder. Reason surfaces as a native
  // tooltip — keeps the row tight while giving the artist the why.
  const tone =
    qc.verdict === "ok"
      ? "border-emerald-700/60 bg-emerald-900/30 text-emerald-200"
      : qc.verdict === "warn"
      ? "border-amber-700/60 bg-amber-900/30 text-amber-200"
      : "border-rose-700/60 bg-rose-900/30 text-rose-200";
  return (
    <span
      title={`Gemini QC: ${qc.reason}`}
      className={`ml-1 rounded border px-2 py-0.5 font-mono text-[10.5px] ${tone}`}
    >
      QC: {qc.verdict}
    </span>
  );
}

function RecipeEditor({
  seq,
  recipe,
  onPatch,
  disabled,
}: {
  seq: SequenceMeta;
  recipe: BulkRecipe;
  onPatch: (patch: Partial<BulkRecipe>) => void;
  disabled: boolean;
}) {
  const keyframe = seq.plates[Math.min(recipe.keyframeIndex, seq.plates.length - 1)];

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      <Field label="Subject method" hint="How we find the subject on the keyframe.">
        <div className="flex flex-col gap-1.5">
          {(["search", "prompt", "auto"] as const).map((m) => (
            <label
              key={m}
              className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/50 px-2 py-1.5 text-[11.5px] text-zinc-200 hover:border-zinc-600"
            >
              <input
                type="radio"
                name={`method-${seq.id}`}
                checked={recipe.subjectMethod === m}
                onChange={() => onPatch({ subjectMethod: m })}
                disabled={disabled}
                className="accent-emerald-500"
              />
              <span className="font-medium capitalize">{m}</span>
              <span className="text-[10.5px] text-zinc-500">
                {m === "search"
                  ? "text prompt (SAM 3)"
                  : m === "prompt"
                    ? "click points (SAM 2)"
                    : "auto multi-ID + pick layer"}
              </span>
            </label>
          ))}
        </div>
        {recipe.subjectMethod === "search" && (
          <input
            type="text"
            value={recipe.searchText}
            onChange={(e) => onPatch({ searchText: e.target.value })}
            placeholder='e.g. "the actor", "the green truck"'
            disabled={disabled}
            className="mt-2 w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-[12px] text-zinc-100 placeholder-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
        )}
        {recipe.subjectMethod === "prompt" && (
          <PromptPointEditor
            plateId={keyframe.id}
            points={recipe.promptPoints}
            onChange={(pts) => onPatch({ promptPoints: pts })}
            disabled={disabled}
          />
        )}
        {recipe.subjectMethod === "auto" && (
          <AutoLayerEditor
            plateId={keyframe.id}
            picked={recipe.autoLayerId}
            onPick={(id) => onPatch({ autoLayerId: id })}
            disabled={disabled}
          />
        )}
      </Field>

      <div className="flex flex-col gap-4">
        <Field label="Keyframe" hint="Which frame seeds the track.">
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={Math.max(0, seq.n_frames - 1)}
              value={recipe.keyframeIndex}
              onChange={(e) => onPatch({ keyframeIndex: Number(e.target.value) })}
              disabled={disabled}
              className="flex-1 accent-emerald-500"
              aria-label="keyframe index"
            />
            <span className="w-16 text-right font-mono text-[11px] text-zinc-300">
              {recipe.keyframeIndex + 1} / {seq.n_frames}
            </span>
          </div>
        </Field>

        <Field label="Outputs" hint="At least one required. Soft matte includes a binary channel.">
          <div className="flex flex-col gap-1">
            <Toggle
              checked={recipe.outputs.hardMask}
              onChange={(v) =>
                onPatch({ outputs: { ...recipe.outputs, hardMask: v } })
              }
              label="Hard mask sequence"
              sub="binary per-frame masks (SAM 2 propagate + pymatting passthrough)"
              disabled={disabled}
            />
            <Toggle
              checked={recipe.outputs.softMatte}
              onChange={(v) =>
                onPatch({ outputs: { ...recipe.outputs, softMatte: v } })
              }
              label="Soft matte sequence"
              sub="alpha plates (ViTMatte, pymatting, or BiRefNet)"
              disabled={disabled}
            />
          </div>
          {recipe.outputs.softMatte && (
            <div className="mt-2 flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="text-[10.5px] text-zinc-500">Engine:</span>
                <select
                  value={recipe.matteEngine}
                  onChange={(e) =>
                    onPatch({ matteEngine: e.target.value as MatteEngine })
                  }
                  disabled={disabled}
                  className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:border-emerald-500 focus:outline-none"
                >
                  <option value="vitmatte">ViTMatte (hair edges)</option>
                  <option value="pymatting">pymatting (fast)</option>
                  <option value="birefnet">BiRefNet (independent per-frame)</option>
                </select>
              </div>
              {recipe.matteEngine === "birefnet" && (
                <p className="text-[10.5px] leading-snug text-amber-300/80">
                  BiRefNet outputs one alpha per frame — the same file lands in
                  both the hard-mask and soft-matte export slots. Ticking
                  hard-mask alone (without soft-matte) silently falls back to
                  pymatting.
                </p>
              )}
            </div>
          )}
        </Field>

        <Field label="Export formats" hint="Bundled at the end of the run.">
          <div className="flex gap-3">
            <Toggle
              checked={recipe.exportFormats.png}
              onChange={(v) =>
                onPatch({ exportFormats: { ...recipe.exportFormats, png: v } })
              }
              label="PNG ####"
              sub=""
              disabled={disabled}
            />
            <Toggle
              checked={recipe.exportFormats.exr}
              onChange={(v) =>
                onPatch({ exportFormats: { ...recipe.exportFormats, exr: v } })
              }
              label="EXR ####"
              sub=""
              disabled={disabled}
            />
          </div>
        </Field>
      </div>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div>
        <h4 className="text-[10.5px] uppercase tracking-[0.16em] text-emerald-400/80">
          {label}
        </h4>
        {hint && <p className="mt-0.5 text-[10.5px] text-zinc-500">{hint}</p>}
      </div>
      <div>{children}</div>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  sub,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  sub?: string;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/50 px-2 py-1.5 text-[11.5px] text-zinc-200 hover:border-zinc-600">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        className="h-3.5 w-3.5 accent-emerald-500"
      />
      <span className="flex flex-col leading-tight">
        <span className="font-medium">{label}</span>
        {sub && <span className="text-[10px] text-zinc-500">{sub}</span>}
      </span>
    </label>
  );
}

/** Inline point picker: click the keyframe thumbnail to drop positive
 *  points; shift-click to drop a negative. Points stored as normalised
 *  fractions of the source resolution so they work regardless of the
 *  display size. */
function PromptPointEditor({
  plateId,
  points,
  onChange,
  disabled,
}: {
  plateId: string;
  points: PromptPoint[];
  onChange: (pts: PromptPoint[]) => void;
  disabled?: boolean;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  // Track natural size in state so the dot overlay reflows correctly when
  // the keyframe image loads. Reading from the ref during render would be
  // a use-during-render violation and miss the first frame.
  const [natural, setNatural] = useState<{ w: number; h: number }>({ w: 1, h: 1 });

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;
    const rect = img.getBoundingClientRect();
    const xPx = e.clientX - rect.left;
    const yPx = e.clientY - rect.top;
    if (xPx < 0 || yPx < 0 || xPx > rect.width || yPx > rect.height) return;
    const x = (xPx / rect.width) * img.naturalWidth;
    const y = (yPx / rect.height) * img.naturalHeight;
    const label: 0 | 1 = e.shiftKey ? 0 : 1;
    onChange([...points, { x, y, label }]);
  };

  const clear = () => onChange([]);
  const undo = () => onChange(points.slice(0, -1));

  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div
        onClick={onClick}
        className="relative cursor-crosshair overflow-hidden rounded-md border border-zinc-800 bg-zinc-900"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={imgRef}
          src={plateUrl(plateId)}
          alt="keyframe"
          crossOrigin="anonymous"
          onLoad={(e) => {
            const t = e.currentTarget;
            setNatural({ w: t.naturalWidth, h: t.naturalHeight });
          }}
          className="block w-full select-none"
          draggable={false}
        />
        {points.map((p, i) => (
          <span
            key={i}
            aria-hidden
            style={{
              left: `${(p.x / natural.w) * 100}%`,
              top: `${(p.y / natural.h) * 100}%`,
            }}
            className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 ${
              p.label === 1 ? "border-emerald-300 bg-emerald-500" : "border-rose-300 bg-rose-500"
            } h-3 w-3 shadow`}
          />
        ))}
      </div>
      <div className="flex items-center justify-between text-[10.5px] text-zinc-500">
        <span>
          Click = positive · Shift+click = negative · {points.length} point
          {points.length === 1 ? "" : "s"}
        </span>
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={undo}
            disabled={disabled || points.length === 0}
            className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10.5px] text-zinc-300 hover:border-zinc-600 disabled:opacity-40"
          >
            Undo
          </button>
          <button
            type="button"
            onClick={clear}
            disabled={disabled || points.length === 0}
            className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10.5px] text-zinc-300 hover:border-zinc-600 disabled:opacity-40"
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  );
}

/** Lazy auto-segment preview. Runs createAutoJob on the keyframe on
 *  demand (Run preview button), polls, then renders a layer grid. Clicking
 *  a layer stores its id in recipe.autoLayerId so the runner picks the
 *  same mask file when it actually executes. */
function AutoLayerEditor({
  plateId,
  picked,
  onPick,
  disabled,
}: {
  plateId: string;
  picked: number | null;
  onPick: (id: number | null) => void;
  disabled?: boolean;
}) {
  const [phase, setPhase] = useState<"idle" | "running" | "done" | "failed">("idle");
  const [layers, setLayers] = useState<AutoLayer[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Reset preview if the keyframe changes — the layer ids only make sense
  // for the plate they were generated against.
  useEffect(() => {
    setPhase("idle");
    setLayers([]);
    setJobId(null);
    setError(null);
    onPick(null);
    // onPick comes from a parent closure; depending on it would loop, so
    // we intentionally exclude it from the deps list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plateId]);

  const run = async () => {
    setPhase("running");
    setError(null);
    try {
      const job = await createAutoJob({ plate_id: plateId });
      setJobId(job.id);
      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        const j = await getJob<AutoResult>(job.id);
        if (j.status === "succeeded") {
          setLayers(j.result?.layers ?? []);
          setPhase("done");
          return;
        }
        if (j.status === "failed") {
          throw new Error(j.error ?? "Auto job failed");
        }
      }
    } catch (e) {
      setPhase("failed");
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (phase === "idle") {
    return (
      <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-amber-900/40 bg-amber-950/20 p-2">
        <p className="text-[10.5px] leading-snug text-amber-200/80">
          Run preview to fetch the SAM auto multi-ID layers on this keyframe,
          then click the subject layer.
        </p>
        <button
          type="button"
          onClick={run}
          disabled={disabled}
          className="self-start rounded border border-emerald-700/60 bg-emerald-900/30 px-2 py-0.5 text-[11px] text-emerald-200 hover:border-emerald-500 disabled:opacity-40"
        >
          Run preview
        </button>
      </div>
    );
  }
  if (phase === "running") {
    return (
      <p className="mt-2 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-[10.5px] text-zinc-400">
        Running auto-segment on keyframe… (first run loads weights, ~30 s)
      </p>
    );
  }
  if (phase === "failed") {
    return (
      <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-rose-900/40 bg-rose-950/20 p-2">
        <p className="text-[10.5px] text-rose-200">{error}</p>
        <button
          type="button"
          onClick={run}
          disabled={disabled}
          className="self-start rounded border border-rose-700/60 bg-rose-900/30 px-2 py-0.5 text-[11px] text-rose-200 hover:border-rose-500"
        >
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <p className="text-[10.5px] text-zinc-500">
        {layers.length} layer{layers.length === 1 ? "" : "s"} · click the subject.
      </p>
      <div className="grid grid-cols-4 gap-1.5">
        {layers.map((l) => {
          const isPicked = picked === l.id;
          return (
            <button
              key={l.id}
              type="button"
              onClick={() => onPick(isPicked ? null : l.id)}
              disabled={disabled}
              className={`relative overflow-hidden rounded border bg-zinc-900 transition-colors ${
                isPicked
                  ? "border-emerald-500 ring-1 ring-emerald-500"
                  : "border-zinc-800 hover:border-zinc-600"
              }`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={jobId ? jobFileUrl(jobId, l.file) : ""}
                alt={`layer ${l.id}`}
                crossOrigin="anonymous"
                className="block aspect-video w-full object-cover"
              />
              <span className="absolute inset-x-0 bottom-0 bg-black/60 px-1 py-0.5 font-mono text-[9px] text-zinc-200">
                #{l.id} · {Math.round(l.area / 1000)}k px
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function makeDefaultRecipe(sequenceId: string): BulkRecipe {
  return {
    sequenceId,
    enabled: false,
    keyframeIndex: 0,
    subjectMethod: "search",
    autoLayerId: null,
    promptPoints: [],
    searchText: "",
    outputs: { hardMask: false, softMatte: true },
    matteEngine: "vitmatte",
    exportFormats: { png: true, exr: true },
    status: "pending",
  };
}

function supportsDirectoryPicker(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

/** Stream each completed sequence's export zips into a user-picked folder.
 *
 *  Chromium-family browsers (Chrome/Edge/Arc) expose `showDirectoryPicker`
 *  which returns a write-capable directory handle — we drop a timestamped
 *  `carve-batch-YYYYMMDD-HHMMSS/` subfolder under it, then write each zip
 *  via streaming pipeTo. Total bytes never sit in JS memory.
 *
 *  Safari/Firefox don't implement the API. We fall back to triggering one
 *  download per zip via ephemeral `<a download>` clicks; each file lands in
 *  the browser's default Downloads folder with the same suggested name.
 */
async function saveAllToFolder(
  groups: { seqId: string; links: DownloadLink[] }[],
): Promise<void> {
  if (groups.length === 0) return;

  if (!supportsDirectoryPicker()) {
    for (const { links } of groups) {
      for (const d of links) {
        const a = document.createElement("a");
        a.href = d.url;
        a.download = d.filename;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Brief gap so Chromium doesn't coalesce same-origin clicks into
        // the "multiple downloads" prompt — small enough to feel instant.
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    toast.success("Downloads started", {
      description:
        "Browser doesn't expose a folder picker — files land in your default Downloads folder.",
    });
    return;
  }

  // showDirectoryPicker is widened on `window` only in lib.dom.d.ts for the
  // File System Access API; cast through unknown to avoid pulling the full
  // type into the project.
  const picker = (
    window as unknown as {
      showDirectoryPicker: (opts?: {
        id?: string;
        mode?: "read" | "readwrite";
        startIn?: "downloads" | "desktop" | "documents";
      }) => Promise<FileSystemDirectoryHandle>;
    }
  ).showDirectoryPicker;

  const root = await picker({
    id: "carve-batch",
    mode: "readwrite",
    startIn: "downloads",
  });

  const stamp = new Date()
    .toISOString()
    .replace(/[:T]/g, "-")
    .replace(/\..+$/, "");
  const batchDir = await root.getDirectoryHandle(`carve-batch-${stamp}`, {
    create: true,
  });

  let written = 0;
  let failed = 0;
  const failures: string[] = [];

  for (const { links } of groups) {
    for (const d of links) {
      try {
        const res = await fetch(d.url);
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const fileHandle = await batchDir.getFileHandle(d.filename, {
          create: true,
        });
        const writable = await fileHandle.createWritable();
        await res.body.pipeTo(writable);
        written++;
      } catch (err) {
        failed++;
        failures.push(
          `${d.filename}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  if (failed === 0) {
    toast.success(`Saved ${written} zip${written === 1 ? "" : "s"}`, {
      description: `carve-batch-${stamp}/ in the folder you picked.`,
    });
  } else {
    toast.error(`${failed} of ${written + failed} downloads failed`, {
      description: failures.slice(0, 3).join("\n"),
    });
  }
}
