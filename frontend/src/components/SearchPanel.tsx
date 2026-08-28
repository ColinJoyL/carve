"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";

import JobProgress from "@/components/JobProgress";
import EmptyHint from "@/components/ui/EmptyHint";
import Section from "@/components/ui/Section";
import SequenceApply from "@/components/SequenceApply";
import SequenceTrack from "@/components/SequenceTrack";
import StatusPill from "@/components/StatusPill";
import Tip from "@/components/ui/Tip";
import { apiBase, createCrowdJob, createSearchJob, jobFileUrl, type SearchEngine, type SearchResult } from "@/lib/api";

// A third "engine" — internally fires /jobs/crowd instead of /jobs/search.
// Same result shape (instances + overlay) so the rest of the panel is unchanged.
type PanelEngine = SearchEngine | "crowd";
import { useJobSubmit } from "@/lib/useJobSubmit";
import { useCarveStore } from "@/lib/store";
import { useJob } from "@/lib/useJob";

interface Props {
  plateId: string;
  projectId?: string | null;
}

const SUGGESTIONS = [
  "person",
  "the man on the left",
  "the woman in the red dress",
  "car",
  "all the cats",
];

export default function SearchPanel({ plateId, projectId }: Props) {
  const searchJobId = useCarveStore((s) => s.searchJobId);
  const setSearchJobId = useCarveStore((s) => s.setSearchJobId);
  const searchText = useCarveStore((s) => s.searchText);
  const setSearchText = useCarveStore((s) => s.setSearchText);
  const selectedSearchInstance = useCarveStore((s) => s.selectedSearchInstance);
  const setSelectedSearchInstance = useCarveStore((s) => s.setSelectedSearchInstance);
  const setMatteSource = useCarveStore((s) => s.setMatteSource);
  const addPaintedMatteSource = useCarveStore((s) => s.addPaintedMatteSource);
  const setMode = useCarveStore((s) => s.setMode);

  const [localText, setLocalText] = useState(searchText);
  // Per-session engine choice. sam3 = one-shot text→mask (default, fastest);
  // owlv2_sam2 = OWLv2 grounds → HQ-SAM 2 refines (Apache-2.0 path, better on
  // small/cluttered subjects). Not stored — users rarely flip mid-session and
  // we don't want it to leak across sessions where SAM 3 is the right call.
  const [engine, setEngine] = useState<PanelEngine>("sam3");
  // Multi-select for "Send to Matte". Distinct from selectedSearchInstance
  // (which controls which one is overlaid on the central viewer); a user
  // can highlight one for preview while ticking several others to send.
  const [pickedForMatte, setPickedForMatte] = useState<Set<number>>(new Set());
  // Union mode → composite all picked masks client-side into one combined
  // base64 PNG and add as a single "painted" source. Off → each picked
  // instance becomes its own source in the matte queue.
  const [unionMode, setUnionMode] = useState(false);
  const [sending, setSending] = useState(false);
  // Pre-computed union mask for Track. We composite client-side whenever
  // the picked set or unionMode changes, so the Track button can hand the
  // data: URL to SequenceTrack like any other source. null when no union
  // is possible (none picked, or unionMode off).
  const [unionDataUrl, setUnionDataUrl] = useState<string | null>(null);

  const { data: job, error } = useJob<SearchResult>(searchJobId);
  const { submit, submitting } = useJobSubmit();
  const result = job?.status === "succeeded" ? job.result : null;
  const busy = submitting || (job && (job.status === "pending" || job.status === "running"));

  // Reset selection to "show all" (id 0 = no specific instance) whenever
  // a fresh job's result arrives. The central viewer falls through to the
  // combined overlay.png — every instance composed together like Auto —
  // until the user clicks a specific one. Important for Crowd mode: with
  // 100+ IDs, auto-selecting the first one would hide the dense overlay
  // and force the artist to click "Show all" before they could see the
  // mass of detections their run actually produced.
  useEffect(() => {
    if (result) {
      // Use the first instance's real id — model ids often start at 1,
      // so defaulting to 0 left every "Send to Matte" click as a silent
      // no-op because the find() below couldn't match.
      setSelectedSearchInstance(result.instances[0]?.id ?? 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchJobId]);

  // Clear multi-select when the search results change so a stale set
  // doesn't leak across queries.
  useEffect(() => {
    setPickedForMatte(new Set());
    setUnionDataUrl(null);
  }, [searchJobId]);

  // Recompute the union mask whenever the picked set or unionMode changes.
  // Lets Track use the union as a normal data: URL keyframe without
  // duplicating the composite logic in two places.
  useEffect(() => {
    if (!unionMode || !result || !searchJobId || pickedForMatte.size === 0) {
      setUnionDataUrl(null);
      return;
    }
    let cancelled = false;
    const ids = [...pickedForMatte].sort((a, b) => a - b);
    const urls = ids
      .map((id) => result.instances.find((i) => i.id === id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .map((inst) => `${apiBase}/jobs/${searchJobId}/files/${inst.file}`);
    if (urls.length === 0) {
      setUnionDataUrl(null);
      return;
    }
    unionMasks(urls)
      .then(({ dataUrl }) => {
        if (!cancelled) setUnionDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setUnionDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [unionMode, pickedForMatte, result, searchJobId]);

  const togglePicked = (id: number) =>
    setPickedForMatte((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const sendPickedToMatte = async () => {
    if (!result || !searchJobId || pickedForMatte.size === 0) return;
    setSending(true);
    try {
      const ids = [...pickedForMatte].sort((a, b) => a - b);
      const picked = ids
        .map((id) => result.instances.find((i) => i.id === id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));

      if (unionMode) {
        // Client-side union: load each instance mask, OR them onto a
        // single canvas with composite "lighter", export as base64.
        const merged = await unionMasks(
          picked.map(
            (inst) => `${apiBase}/jobs/${searchJobId}/files/${inst.file}`,
          ),
        );
        const label = `search · ${result.text} · union of ${picked.length}`;
        addPaintedMatteSource(label, merged.dataUrl, merged.b64);
        toast.success(`Sent union of ${picked.length} instances to Matte`);
      } else {
        for (const inst of picked) {
          const file = `inst_${String(inst.id).padStart(3, "0")}.png`;
          setMatteSource(
            searchJobId,
            inst.id,
            "prompt",
            `search · ${result.text} · #${inst.id}`,
            `${apiBase}/jobs/${searchJobId}/files/${file}`,
          );
        }
        toast.success(`Sent ${picked.length} instance${picked.length > 1 ? "s" : ""} to Matte`);
      }
      setMode("matte");
      setPickedForMatte(new Set());
    } catch (e) {
      toast.error("Send to Matte failed", { description: (e as Error).message });
    } finally {
      setSending(false);
    }
  };

  const onRun = async () => {
    const t = localText.trim();
    if (!t) {
      toast.error(
        engine === "crowd"
          ? "Type a noun to find everywhere (e.g. person, squirrel, head)"
          : "Type something to search for",
      );
      return;
    }
    setSearchText(engine === "crowd" ? `${t} (crowd)` : t);
    setSelectedSearchInstance(0);
    if (engine === "crowd") {
      const { job, error: submitError } = await submit(
        createCrowdJob({ plate_id: plateId, text: t }),
      );
      if (job) setSearchJobId(job.id);
      else toast.error("Crowd run failed", { description: submitError?.message ?? "Submit failed" });
      return;
    }
    const { job, error: submitError } = await submit(
      createSearchJob({ plate_id: plateId, text: t, engine }),
    );
    if (job) setSearchJobId(job.id);
    else toast.error("Search failed", { description: submitError?.message ?? "Submit failed" });
  };

  return (
    <div className="flex flex-col gap-5 p-4">
      <header className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Search</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
            Type what you want. The engine finds every matching instance and returns a mask per one.
          </p>
        </div>
        <StatusPill status={job?.status} />
      </header>

      {!result && !busy && (
        <EmptyHint
          title={
            engine === "crowd"
              ? "Tiled per-person crowd segmentation"
              : "Describe the subject in plain words"
          }
        >
          {engine === "owlv2_sam2" ? (
            <>
              OWLv2 grounds short noun phrases — &ldquo;a person&rdquo;, &ldquo;a red car&rdquo;,
              &ldquo;a dog&rdquo;. Comma-separate for multiple targets. Best on small, cluttered,
              or partially occluded subjects.
            </>
          ) : engine === "crowd" ? (
            <>
              Splits the plate into overlapping 1024-pixel tiles, runs SAM 3 with your
              noun on each, then dedupes across tiles. Built for dense same-class plates
              (stadium crowd, school of fish, regiment of soldiers) where Search returns
              10 instances but you need every one.
            </>
          ) : (
            <>
              SAM 3 understands appearance, position, and colour — &ldquo;the man on the left&rdquo;,
              &ldquo;the woman in the red dress&rdquo;. Best when you can name what you want to
              isolate but don&apos;t want to click points.
            </>
          )}
        </EmptyHint>
      )}

      <Section title="Engine">
        <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
          {([
            {
              id: "sam3" as const,
              label: "SAM 3",
              caption: "One-shot text → mask · best on clean scenes",
            },
            {
              id: "owlv2_sam2" as const,
              label: "OWLv2 + SAM",
              caption: "Grounding → SAM · sharper on small / cluttered / occluded",
            },
            {
              id: "crowd" as const,
              label: "Crowd",
              caption: "Tiled SAM 3 every-person · for dense crowd footage",
            },
          ]).map((e) => (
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
        <p className="text-[10.5px] leading-snug text-zinc-500">
          {engine === "sam3"
            ? "SAM 3 — one model resolves text directly into instance masks."
            : engine === "owlv2_sam2"
              ? "OWLv2 (Apache-2.0) detects boxes from your text, HQ-SAM 2 refines each into a mask. Slower but typically cleaner on small or cluttered subjects."
              : "Crowd mode — tiled SAM 3 with deduped prompts of your noun (person, squirrel, soldier, …). Built for dense same-class plates where Search returns 10 instances but you need every one."}
        </p>
      </Section>

      <Section title={engine === "crowd" ? "Run" : "Query"}>
        <div className="flex gap-1.5">
          <input
            type="text"
            value={localText}
            onChange={(e) => setLocalText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onRun();
            }}
            placeholder={
              engine === "crowd"
                ? "Crowd noun: person · squirrel · soldier · head · …"
                : "e.g. the man in the red shirt"
            }
            className="flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none"
          />
          <Tip label={engine === "crowd" ? "Run crowd segmentation" : "Run search"} shortcut="↵" side="left">
            <button
              onClick={onRun}
              disabled={Boolean(busy)}
              className="rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 text-[12px] font-semibold text-emerald-950 transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500"
            >
              {submitting ? "Submitting…" : busy ? "Running…" : engine === "crowd" ? "Run crowd" : "Run"}
            </button>
          </Tip>
        </div>
        <div className="flex flex-wrap gap-1">
          {(engine === "crowd"
            ? ["person", "squirrel", "soldier", "head", "fan"]
            : SUGGESTIONS
          ).map((s) => (
            <button
              key={s}
              onClick={() => {
                setLocalText(s);
              }}
              className="rounded-full border border-zinc-800 bg-zinc-900/40 px-2 py-0.5 text-[10px] text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200"
            >
              {s}
            </button>
          ))}
        </div>
        <JobProgress
          job={job}
          expectedSeconds={engine === "crowd" ? 30 : engine === "owlv2_sam2" ? 6 : 8}
          warmupLabel={
            engine === "owlv2_sam2"
              ? "Loading OWLv2 weights · ~15 s on first run"
              : engine === "crowd"
                ? "Crowd: tiling + per-tile SAM 3 (~30–60 s on 4K plates)"
                : "Loading SAM 3 weights · ~30–60 s on first run"
          }
          submitting={submitting}
        />
      </Section>

      {/* Crowd op isn't wired into the sequence-apply blueprint engine yet,
          so only surface "run across all frames" for search engines. */}
      {engine !== "crowd" && (
        <SequenceApply
          plateId={plateId}
          projectId={projectId}
          capture={() =>
            !searchText.trim()
              ? null
              : [{ op: "search", params: { text: searchText.trim() } }]
          }
          label={`Search "${searchText.trim() || "…"}" across all frames`}
        />
      )}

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

      {result && searchJobId && (
        <>
          {/* Crowd mode produces a ready-made bundle (ObjectID EXR + per-
              instance masks + people.json). Expose it as a one-click
              "Export all IDs" panel above the instance grid. Search engines
              don't build this bundle today; we still expose the per-instance
              EXR if it's present, but the zip is the main affordance. */}
          {(result.export_zip || result.exr) && (
            <Section title={`Export all IDs · ${result.instances.length}`}>
              <div className="flex flex-col gap-1.5">
                {result.export_zip && (
                  <a
                    href={jobFileUrl(searchJobId, result.export_zip)}
                    download
                    className="flex h-9 items-center justify-between rounded-md border border-emerald-700/60 bg-emerald-900/30 px-3 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
                  >
                    <span>Bundle · EXR + per-ID masks + JSON</span>
                    <span className="font-mono text-[10px] text-emerald-400/80">{result.export_zip}</span>
                  </a>
                )}
                {result.exr && (
                  <a
                    href={jobFileUrl(searchJobId, result.exr)}
                    download
                    className="flex h-9 items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
                  >
                    <span>ObjectID EXR only</span>
                    <span className="font-mono text-[10px] text-zinc-500">{result.exr}</span>
                  </a>
                )}
                <p className="text-[10.5px] leading-snug text-zinc-500">
                  ObjectID convention: each pixel carries the integer ID of its
                  instance in the EXR&apos;s <span className="font-mono">id</span> channel —
                  isolate person N in Nuke with <span className="font-mono">id == N</span>.
                  {typeof result.coverage === "number" && (
                    <> Coverage: <span className="font-mono">{Math.round(result.coverage * 100)}%</span>.</>
                  )}
                </p>
              </div>
            </Section>
          )}
          <Section title={`Instances · ${result.n_instances}`}>
            {result.instances.length === 0 ? (
              <p className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[11px] text-zinc-400">
                Nothing matched <span className="font-mono">&quot;{result.text}&quot;</span>. Try a
                shorter or more concrete phrase — or switch engines and run again.
              </p>
            ) : (
              <>
              {/* "All" pill — toggles the central viewer back to the
                  combined colored overlay (every instance at once, like
                  Auto's default). selectedSearchInstance===0 means "no
                  specific instance selected" → viewer falls through to
                  overlay.png in the project page row code. */}
              <div className="-mt-1 flex items-center justify-between gap-2">
                <p className="min-w-0 flex-1 text-[10.5px] leading-snug text-zinc-500">
                  Click an instance to focus · shift-click adds to Matte
                </p>
                <button
                  onClick={() => setSelectedSearchInstance(0)}
                  aria-pressed={selectedSearchInstance === 0}
                  title={
                    selectedSearchInstance === 0
                      ? "All instances are shown in the viewer"
                      : "Show all instances in the viewer"
                  }
                  className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                    selectedSearchInstance === 0
                      ? "border-emerald-500/60 bg-emerald-900/30 text-emerald-200"
                      : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
                  }`}
                >
                  {selectedSearchInstance === 0 ? "✓ All" : "All"}
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {result.instances.map((inst) => {
                  const isActive = selectedSearchInstance === inst.id;
                  const isPicked = pickedForMatte.has(inst.id);
                  return (
                    <Tip
                      key={inst.id}
                      label={`Instance ${inst.id} — score ${inst.score.toFixed(2)}`}
                      side="left"
                    >
                      <button
                        onClick={(e) => {
                          // Shift-click → toggle multi-select for Matte.
                          // Plain click → set preview-active.
                          if (e.shiftKey) togglePicked(inst.id);
                          else setSelectedSearchInstance(inst.id);
                        }}
                        className={`group relative overflow-hidden rounded-md border bg-zinc-950 transition-all ${
                          isPicked
                            ? "border-emerald-500 ring-2 ring-emerald-500/60"
                            : isActive
                              ? "border-emerald-400 ring-1 ring-emerald-400/60"
                              : "border-zinc-800 hover:border-zinc-600"
                        }`}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={jobFileUrl(searchJobId, inst.file)}
                          alt={`instance ${inst.id}`}
                          crossOrigin="anonymous"
                          className="aspect-square w-full object-contain"
                        />
                        {/* Corner check — separate click target so non-shift
                            users can multi-select too. stopPropagation
                            prevents this from also flipping the preview. */}
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            togglePicked(inst.id);
                          }}
                          aria-label={isPicked ? `unpick instance ${inst.id}` : `pick instance ${inst.id} for matte`}
                          className={`absolute right-1 top-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded border text-[11px] font-bold transition-colors ${
                            isPicked
                              ? "border-emerald-500 bg-emerald-500 text-emerald-950"
                              : "border-zinc-700 bg-zinc-950/70 text-zinc-400 hover:border-emerald-500 hover:text-emerald-300"
                          }`}
                        >
                          {isPicked ? "✓" : "+"}
                        </span>
                        <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-zinc-950/95 to-transparent px-1.5 py-1 font-mono text-[10px]">
                          <span className="text-zinc-500">#{inst.id}</span>
                          <span className="text-zinc-200">{inst.score.toFixed(2)}</span>
                        </div>
                      </button>
                    </Tip>
                  );
                })}
              </div>
              </>
            )}
          </Section>

          {pickedForMatte.size > 0 && (
            <Section title={`Batch · ${pickedForMatte.size} picked`}>
              <label className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                <span>Combine into a single mask</span>
                <button
                  type="button"
                  onClick={() => setUnionMode((v) => !v)}
                  role="switch"
                  aria-checked={unionMode}
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                    unionMode ? "bg-emerald-500" : "bg-zinc-700"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      unionMode ? "translate-x-4" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </label>
              <p className="mb-2 rounded border border-zinc-800/60 bg-zinc-900/50 px-2 py-1 text-[10.5px] leading-snug text-zinc-500">
                {unionMode
                  ? "Union: OR all picked masks into one combined source. Good for “matte every X”."
                  : "Separate: each picked instance lands as its own source in the Matte queue. Pick which to matte from there."}
              </p>
              <button
                onClick={sendPickedToMatte}
                disabled={sending}
                className="flex h-9 w-full items-center justify-center rounded-md border border-emerald-700/60 bg-emerald-900/30 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sending
                  ? "Sending…"
                  : `Send ${pickedForMatte.size} ${unionMode ? "→ union" : pickedForMatte.size > 1 ? "instances" : "instance"} to Matte →`}
              </button>
              {unionMode && (
                <div className="mt-2">
                  <SequenceTrack
                    plateId={plateId}
                    projectId={projectId}
                    sourceMaskUrl={unionDataUrl}
                    sourceNoun={`union of ${pickedForMatte.size} instances`}
                    missingSourceHint="Pick at least one instance to compose the union."
                  />
                </div>
              )}
            </Section>
          )}

          {result.instances.length > 0 && (() => {
            const activeInstance =
              result.instances.find((i) => i.id === selectedSearchInstance)
              ?? result.instances[0]
              ?? null;
            const activeInstanceUrl = activeInstance
              ? `${apiBase}/jobs/${searchJobId}/files/${activeInstance.file}`
              : null;
            return (
              <Section title={`Instance ${selectedSearchInstance}`}>
                <div className="grid grid-cols-2 gap-2">
                  <a
                    href={activeInstanceUrl ?? "#"}
                    download
                    className="flex h-8 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[12px] text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
                  >
                    Download PNG
                  </a>
                  <button
                    onClick={() => {
                      if (!activeInstance || !activeInstanceUrl) return;
                      setMatteSource(
                        searchJobId,
                        activeInstance.id,
                        "prompt",
                        `search · ${result.text} · #${activeInstance.id}`,
                        activeInstanceUrl,
                      );
                      setMode("matte");
                      toast.success("Sent to Matte", { description: `Instance #${activeInstance.id} ready` });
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
                    sourceMaskUrl={activeInstanceUrl}
                    sourceNoun={`instance #${selectedSearchInstance} mask`}
                    missingSourceHint="Pick an instance above first."
                  />
                </div>
              </Section>
            );
          })()}
        </>
      )}
    </div>
  );
}

/** Load N mask PNGs and OR them together into a single grayscale composite.
 *
 *  Each mask is white-on-black silhouette; we paint them on top of each
 *  other with globalCompositeOperation = "lighter" so white pixels add
 *  (effectively a max). Returns both the data URL (for store/preview)
 *  and the raw base64 body (for createMatteJob's painted_mask_png_b64).
 *
 *  Falls back to the first mask's dimensions; assumes all masks share
 *  the same plate resolution (SAM-3 always emits at plate size). */
async function unionMasks(urls: string[]): Promise<{ dataUrl: string; b64: string }> {
  if (urls.length === 0) throw new Error("nothing to union");
  const load = (url: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`couldn't load mask ${url}`));
      img.src = url;
    });
  const images = await Promise.all(urls.map(load));
  const w = images[0].naturalWidth;
  const h = images[0].naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  // Black background; white pixels from each mask add together.
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = "lighter";
  for (const img of images) {
    ctx.drawImage(img, 0, 0, w, h);
  }
  const dataUrl = canvas.toDataURL("image/png");
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return { dataUrl, b64 };
}
