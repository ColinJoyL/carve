"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { plateUrl, type PlateMeta } from "@/lib/api";

/**
 * A "layer" is one row in the stacked viewer — Source on top, then any
 * generated outputs (Auto / Prompt / Search / Matte). Each layer shows the
 * SAME frame index but a different visualization of it, all synced to one
 * timeline below. This is what the lead asked for: "if I get the matte of
 * that prompt I need to see three plates in the center".
 */
export interface OutputLayer {
  kind: "auto" | "prompt" | "search" | "matte";
  /** Display label shown above the row. */
  label: string;
  /** One url per frame index. null = no result for that frame; the row shows
   *  a "no result" placeholder rather than collapsing so columns stay aligned. */
  urls: (string | null)[];
  /** Job id per frame index, used by the row-level delete button. null if
   *  there's no job for this frame (mirrors `urls`). */
  jobIds: (string | null)[];
}

interface Props {
  /** Ordered frames. For a still, pass a single-element array. */
  frames: PlateMeta[];
  /** Playback rate. The lead's brief: "frame rate as well". */
  fps: number;
  /** Frame index currently shown. Controlled by the parent so the right
   *  rail's mode tabs can target the same plate as the viewer. */
  activeIndex: number;
  onActiveIndex: (i: number) => void;
  /** Optional generated outputs to stack under the source row. Empty array
   *  → single-row source-only view (the original layout). */
  outputs?: OutputLayer[];
  /** Called when the user clicks "×" on an output row. The parent owns the
   *  bulk-jobs map and is responsible for refetching after the delete
   *  resolves. `scope`: "frame" deletes just the active frame's job for
   *  that layer; "layer" deletes every job in this layer across frames. */
  onDeleteOutput?: (args: {
    kind: OutputLayer["kind"];
    scope: "frame" | "layer";
    /** Visible jobIds for the active frame ("frame" scope) — the most-
     *  recent one per plate is what the row shows. */
    jobIds: string[];
    /** Every plate this row covers. Only meaningful for "layer" scope,
     *  where the handler hits the bulk delete endpoint and removes every
     *  succeeded job of this kind across the sequence — not just the
     *  visible latest-per-plate. */
    plateIds: string[];
  }) => Promise<void> | void;
  /** Optional custom renderer for the Source row. When provided the parent
   *  takes over the source area (used to mount an interactive PlateViewer
   *  with click/paint/overlay support). The pre-warm `<img>` cache is still
   *  mounted underneath so PlateViewer's texture swap on scrub is fast. */
  renderSource?: (frame: PlateMeta) => React.ReactNode;
}

const PLAY_LABEL = "▶";
const PAUSE_LABEL = "❚❚";

/**
 * Stacked video-style player. The Source row is always present; each entry
 * in `outputs` adds another row below it showing that operation's result
 * for the same frame. All rows share one timeline + transport bar.
 *
 * Playback is wall-clock-timed via requestAnimationFrame so the rate stays
 * accurate independent of vsync. Loop / speed / step controls match the
 * "real video player" expectation the lead set — scrub stays as a "jump
 * to frame" affordance but is no longer the primary mechanism.
 */
export default function SequencePlayer({
  frames,
  fps,
  activeIndex,
  onActiveIndex,
  outputs = [],
  onDeleteOutput,
  renderSource,
}: Props) {
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  // Playback direction. Flipped to "reverse" by the rewind button so the
  // player scrubs backwards at the same wall-clock speed until it hits
  // frame 0, then auto-flips to "forward" and plays through.
  const [direction, setDirection] = useState<"forward" | "reverse">("forward");
  // Output layers the user has hidden via the row's eye toggle. Hidden rows
  // collapse to a header-only strip so the eye can re-enable them later.
  const [hiddenLayers, setHiddenLayers] = useState<Set<string>>(new Set());
  // When non-null, that layer's result is folded into the Source row as a
  // side-by-side compare (with a draggable vertical divider) instead of
  // sitting in its own row below.
  const [compareWith, setCompareWith] = useState<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(0);

  // Loaded-count for the SOURCE row's frames. Outputs load lazily and aren't
  // tracked here; their per-row <img> elements show their own placeholders.
  const [sourceLoaded, setSourceLoaded] = useState(0);

  const framesKey = useMemo(
    () => frames.map((f) => f.id).join(","),
    [frames],
  );
  useEffect(() => {
    setSourceLoaded(0);
    setPlaying(false);
    setHiddenLayers(new Set());
    setCompareWith(null);
  }, [framesKey]);

  // Rewind: scrub back at the same wall-clock speed from the current frame
  // to 0, then play forward. If we're already at 0 it's a plain forward play.
  const playFromStart = useCallback(() => {
    setDirection(activeIndex > 0 ? "reverse" : "forward");
    setPlaying(true);
  }, [activeIndex]);

  const toggleHidden = useCallback((kind: string) => {
    setHiddenLayers((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
    // If we're hiding the layer that's currently in compare mode, exit
    // compare too — keeping it on would orphan the slider.
    setCompareWith((cur) => (cur === kind && !hiddenLayers.has(kind) ? null : cur));
  }, [hiddenLayers]);

  const toggleCompare = useCallback((kind: string) => {
    setCompareWith((cur) => (cur === kind ? null : kind));
    // Starting compare on a hidden layer would leave it invisible — unhide.
    setHiddenLayers((prev) => {
      if (!prev.has(kind)) return prev;
      const next = new Set(prev);
      next.delete(kind);
      return next;
    });
  }, []);

  const advance = useCallback(() => {
    if (direction === "reverse") {
      if (activeIndex <= 0) {
        // Hit frame 0: flip to forward and start playing through.
        setDirection("forward");
        onActiveIndex(1 < frames.length ? 1 : 0);
        return;
      }
      onActiveIndex(activeIndex - 1);
      return;
    }
    onActiveIndex(
      activeIndex >= frames.length - 1
        ? loop
          ? 0
          : activeIndex
        : activeIndex + 1,
    );
    if (activeIndex >= frames.length - 1 && !loop) setPlaying(false);
  }, [activeIndex, direction, frames.length, loop, onActiveIndex]);

  useEffect(() => {
    if (!playing) return;
    const frameDurationMs = 1000 / (fps * Math.max(0.05, speed));
    lastTickRef.current = performance.now();
    const tick = (now: number) => {
      if (now - lastTickRef.current >= frameDurationMs) {
        lastTickRef.current = now;
        advance();
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [playing, fps, speed, advance]);

  // Keyboard transport.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (ev.key === " ") {
        ev.preventDefault();
        setDirection("forward");
        setPlaying((p) => !p);
      } else if (ev.key === "ArrowLeft") {
        onActiveIndex(Math.max(0, activeIndex - 1));
      } else if (ev.key === "ArrowRight") {
        onActiveIndex(Math.min(frames.length - 1, activeIndex + 1));
      } else if (ev.key === "Home") {
        onActiveIndex(0);
      } else if (ev.key === "End") {
        onActiveIndex(frames.length - 1);
      } else if (ev.key === "l" || ev.key === "L") {
        setLoop((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeIndex, frames.length, onActiveIndex]);

  if (frames.length === 0) {
    return (
      <section className="flex flex-1 items-center justify-center bg-zinc-950 p-6 text-[12px] text-zinc-500">
        Pick a sequence or still from the left to load it.
      </section>
    );
  }

  const active = frames[activeIndex];
  const allSourceLoaded = sourceLoaded >= frames.length;

  const compareLayer = compareWith
    ? outputs.find((l) => l.kind === compareWith) ?? null
    : null;
  const compareUrl = compareLayer?.urls[activeIndex] ?? null;

  // Visible rows share the stage height evenly. Hidden + compare rows
  // collapse to header-only strips so they still expose their toggles.
  const visibleOutputCount = outputs.filter(
    (l) => !hiddenLayers.has(l.kind) && l.kind !== compareWith,
  ).length;
  const visibleRatio = 1 / (1 + visibleOutputCount);

  return (
    <section className="relative flex flex-1 flex-col bg-zinc-950">
      {/* Stage: stacked layers. Each layer is a row that fills 1/N of the
          available height; the SAME frame index is shown across all layers. */}
      <div className="flex flex-1 min-h-0 flex-col gap-2 overflow-hidden p-3">
        <LayerRow
          label={compareLayer ? `Source ⇆ ${compareLayer.label}` : "Source"}
          ratio={visibleRatio}
          // Source loads ALL frames eagerly so playback is smooth.
          // Stash each frame as an offscreen <img> so the browser cache
          // pre-warms; only the active one is visible.
          eagerFrames={frames}
          activeIndex={activeIndex}
          onFrameLoad={() => setSourceLoaded((n) => n + 1)}
          customContent={
            compareUrl
              ? (
                <CompareOverlay
                  plateId={frames[activeIndex].id}
                  compareUrl={compareUrl}
                  compareLabel={compareLayer?.label ?? "Compare"}
                  onExit={() => setCompareWith(null)}
                />
              )
              : renderSource
                ? renderSource(frames[activeIndex])
                : undefined
          }
        />
        {outputs.map((layer) => {
          const activeJobId = layer.jobIds[activeIndex] ?? null;
          const layerJobIds = layer.jobIds.filter(
            (j): j is string => j !== null,
          );
          const isHidden = hiddenLayers.has(layer.kind);
          const isCompare = compareWith === layer.kind;
          return (
            <LayerRow
              key={layer.kind}
              label={layer.label}
              ratio={visibleRatio}
              collapsed={isHidden || isCompare}
              hidden={isHidden}
              isCompare={isCompare}
              onToggleHidden={() => toggleHidden(layer.kind)}
              onToggleCompare={() => toggleCompare(layer.kind)}
              hasResult={Boolean(layer.urls[activeIndex])}
              urls={layer.urls}
              activeIndex={activeIndex}
              singleAlt={`${layer.label} · frame ${active.frame_number ?? activeIndex}`}
              onDeleteFrame={
                onDeleteOutput && activeJobId
                  ? () =>
                      onDeleteOutput({
                        kind: layer.kind,
                        scope: "frame",
                        jobIds: [activeJobId],
                        plateIds: frames.map((f) => f.id),
                      })
                  : undefined
              }
              onDeleteLayer={
                onDeleteOutput && layerJobIds.length > 0
                  ? () =>
                      onDeleteOutput({
                        kind: layer.kind,
                        scope: "layer",
                        jobIds: layerJobIds,
                        plateIds: frames.map((f) => f.id),
                      })
                  : undefined
              }
              layerJobCount={layerJobIds.length}
            />
          );
        })}

        {/* Indicator only when there's no customContent. When a PlateViewer
            is mounted in the source slot it manages its own visible-load
            state (silent fallback to <img>), so a separate "loading X/Y"
            chip is redundant — and on Safari the display:none pre-warm
            <img> tags don't reliably fire onLoad, leaving this stuck. */}
        {!renderSource && !allSourceLoaded && (
          <div className="absolute right-4 top-3 rounded bg-black/70 px-2 py-1 font-mono text-[10px] text-zinc-300">
            loading source {sourceLoaded}/{frames.length}
          </div>
        )}
      </div>

      {/* Transport — minimalist NLE strip. Play is the only emphasised
          control. Loop folds into a small toggle pill on the right; speed
          lives behind a chevron menu so it doesn't shout. */}
      <Transport
        playing={playing}
        loop={loop}
        speed={speed}
        activeIndex={activeIndex}
        frames={frames}
        active={active}
        onPlayToggle={() => {
          // Hitting Play (or pause) always resumes/starts in forward direction.
          // Without this, pressing Play mid-rewind would keep rewinding —
          // surprising. Reverse motion is exclusively the rewind-button gesture.
          setDirection("forward");
          setPlaying((p) => !p);
        }}
        onPlayFromStart={playFromStart}
        onLoopToggle={() => setLoop((v) => !v)}
        onSpeedChange={setSpeed}
        onActiveIndex={onActiveIndex}
      />
    </section>
  );
}

interface LayerRowProps {
  label: string;
  /** Fraction of the stage height this row should occupy. We can't use
   *  flex-1 across rows because we want them to share evenly with NO
   *  resize jitter as outputs come and go. */
  ratio: number;
  activeIndex?: number;
  /** Source-row mode: every frame mounted, only active displayed (caches them all). */
  eagerFrames?: PlateMeta[];
  onFrameLoad?: () => void;
  /** Output-row mode: one URL per frame index. Every non-null URL is
   *  pre-warmed via a hidden `<img>` so the result can swap on scrub /
   *  playback at sequence FPS without re-fetching. Null entries render
   *  the "no result for this frame" placeholder. */
  urls?: (string | null)[];
  singleAlt?: string;
  /** Delete the result for the current frame only. Undefined when this row
   *  is the Source row or there's no job for the active frame. */
  onDeleteFrame?: () => Promise<void> | void;
  /** Delete every job behind this row, across every frame in the sequence.
   *  Undefined when there's no job to delete. */
  onDeleteLayer?: () => Promise<void> | void;
  layerJobCount?: number;
  /** Caller-supplied JSX painted INSIDE the row's visual area, on top of any
   *  pre-warm <img> cache. Used to mount the interactive PlateViewer.
   *  When set, the row hides the active-frame <img> so the custom content
   *  is the only visible layer (cache imgs stay loaded with display:none). */
  customContent?: React.ReactNode;
  /** Output-row mode: collapse to a header-only strip (body hidden). Both
   *  the user-hide path AND the compare path use this — the controls in
   *  the header stay clickable so the row can be restored. */
  collapsed?: boolean;
  hidden?: boolean;
  isCompare?: boolean;
  onToggleHidden?: () => void;
  onToggleCompare?: () => void;
  /** When false, hide the compare toggle — comparing an empty row is silly. */
  hasResult?: boolean;
}

function LayerRow({
  label,
  ratio,
  activeIndex,
  eagerFrames,
  onFrameLoad,
  urls,
  singleAlt,
  onDeleteFrame,
  onDeleteLayer,
  layerJobCount = 0,
  customContent,
  collapsed = false,
  hidden = false,
  isCompare = false,
  onToggleHidden,
  onToggleCompare,
  hasResult = false,
}: LayerRowProps) {
  const [deleting, setDeleting] = useState(false);
  const handleDelete = async (fn?: () => Promise<void> | void) => {
    if (!fn) return;
    setDeleting(true);
    try {
      await fn();
    } finally {
      setDeleting(false);
    }
  };
  return (
    <div
      className="relative flex w-full min-h-0 flex-col rounded border border-zinc-800 bg-zinc-950"
      style={{ flex: collapsed ? "0 0 auto" : `${ratio} 1 0` }}
    >
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-2 py-1">
        <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.16em] text-zinc-400">
          {label}
          {isCompare && (
            <span className="rounded bg-emerald-900/40 px-1 text-[9px] font-mono tracking-normal text-emerald-300">
              in compare
            </span>
          )}
          {hidden && (
            <span className="rounded bg-zinc-800/80 px-1 text-[9px] font-mono tracking-normal text-zinc-400">
              hidden
            </span>
          )}
        </span>
        <div className="flex items-center gap-1">
          {onToggleCompare && hasResult && (
            <button
              onClick={onToggleCompare}
              title={isCompare ? "Exit compare" : "Compare against source with a slider"}
              aria-pressed={isCompare}
              aria-label={`toggle compare for ${label}`}
              className={[
                "rounded px-1 py-0 text-[10px]",
                isCompare
                  ? "bg-emerald-900/40 text-emerald-200 hover:bg-emerald-900/60"
                  : "text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200",
              ].join(" ")}
            >
              ⇆ compare
            </button>
          )}
          {onToggleHidden && (
            <button
              onClick={onToggleHidden}
              title={hidden ? "Show this layer" : "Hide this layer"}
              aria-pressed={hidden}
              aria-label={`${hidden ? "show" : "hide"} ${label}`}
              className="rounded px-1 py-0 text-[11px] text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <span aria-hidden="true">{hidden ? "🙈" : "👁"}</span>
            </button>
          )}
          {onDeleteFrame && (
            <button
              onClick={() => handleDelete(onDeleteFrame)}
              disabled={deleting}
              title="Delete result for this frame"
              aria-label={`delete ${label} result for active frame`}
              className="rounded px-1 py-0 text-[10px] text-zinc-500 hover:bg-red-950/40 hover:text-red-400 disabled:opacity-50"
            >
              × frame
            </button>
          )}
          {onDeleteLayer && layerJobCount >= 1 && (
            <button
              onClick={() => handleDelete(onDeleteLayer)}
              disabled={deleting}
              title={
                layerJobCount === 1
                  ? `Delete the only ${label} result in this sequence`
                  : `Delete all ${layerJobCount} ${label} results in this sequence`
              }
              aria-label={`delete all ${label} results`}
              className="rounded px-1 py-0 text-[10px] text-zinc-500 hover:bg-red-950/40 hover:text-red-400 disabled:opacity-50"
            >
              × all ({layerJobCount})
            </button>
          )}
        </div>
      </div>
      {collapsed ? null : (
      <div className="relative flex flex-1 min-h-0 items-center justify-center overflow-hidden">
        {eagerFrames ? (
          <>
            {/* Pre-warm: mount every frame as an <img> so the browser caches
                them. When customContent is set we keep these hidden — the
                cached bytes still help PlateViewer's texture swap on scrub.
                crossOrigin="anonymous" is REQUIRED: PlateViewer loads images
                with crossOrigin too, and the browser keys its image cache on
                whether the request was CORS or not. Without this attr the
                pre-warm and the Pixi loader land in separate cache slots,
                Pixi re-fetches, and a flaky tunnel turn produces the
                "Couldn't load the plate" toast even though the fallback
                <img> renders fine. */}
            {eagerFrames.map((f, i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={f.id}
                src={plateUrl(f.id)}
                alt={f.filename}
                crossOrigin="anonymous"
                // Count both onLoad AND onError so a single broken cache
                // entry can't pin the counter at "loading X-1/X" forever.
                onLoad={onFrameLoad}
                onError={onFrameLoad}
                style={{
                  display: customContent
                    ? "none"
                    : i === (activeIndex ?? 0)
                      ? "block"
                      : "none",
                }}
                className="max-h-full max-w-full object-contain"
              />
            ))}
            {customContent && (
              <div className="absolute inset-0 flex">{customContent}</div>
            )}
          </>
        ) : urls && urls.length > 0 ? (
          (() => {
            const activeUrl = urls[activeIndex ?? 0] ?? null;
            if (!activeUrl && !urls.some((u) => u !== null)) {
              return (
                <span className="font-mono text-[10.5px] text-zinc-600">
                  no result for this frame
                </span>
              );
            }
            // Pre-warm every non-null URL so playback / scrub doesn't refetch
            // on each frame. Only the active index is displayed; the rest sit
            // hidden but already decoded in the browser cache. crossOrigin
            // mirrors the source row's pattern so Pixi + <img> share cache.
            return (
              <>
                {urls.map((u, i) =>
                  u ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      key={`${i}-${u}`}
                      src={u}
                      alt={i === activeIndex ? (singleAlt ?? label) : ""}
                      crossOrigin="anonymous"
                      style={{ display: i === activeIndex ? "block" : "none" }}
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : null,
                )}
                {!activeUrl && (
                  <span className="font-mono text-[10.5px] text-zinc-600">
                    no result for this frame
                  </span>
                )}
              </>
            );
          })()
        ) : (
          <span className="font-mono text-[10.5px] text-zinc-600">
            no result for this frame
          </span>
        )}
      </div>
      )}
    </div>
  );
}

/**
 * Side-by-side compare for Source vs an output layer. Both images are
 * rendered as plain `<img>` elements at `object-contain` so they letterbox
 * to the same rect — the divider then reveals one side or the other by
 * clip-pathing the compare layer to the right of the handle. We deliberately
 * skip the PlateViewer Pixi canvas here: its pan/zoom would fight the
 * divider drag, and alignment with an `<img>` overlay is non-trivial.
 */
function CompareOverlay({
  plateId,
  compareUrl,
  compareLabel,
  onExit,
}: {
  plateId: string;
  compareUrl: string;
  compareLabel: string;
  onExit?: () => void;
}) {
  const [pct, setPct] = useState(50);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const movePct = useCallback((clientX: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const p = ((clientX - rect.left) / rect.width) * 100;
    setPct(Math.max(0, Math.min(100, p)));
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      movePct(e.clientX);
      const onMove = (ev: PointerEvent) => movePct(ev.clientX);
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [movePct],
  );

  return (
    <div
      ref={containerRef}
      className="relative flex-1 select-none overflow-hidden bg-zinc-950"
      onPointerDown={onPointerDown}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={plateUrl(plateId)}
        alt="source"
        crossOrigin="anonymous"
        draggable={false}
        className="absolute inset-0 m-auto max-h-full max-w-full object-contain"
      />
      <div
        className="absolute inset-0"
        style={{ clipPath: `inset(0 0 0 ${pct}%)` }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={compareUrl}
          alt={compareLabel}
          crossOrigin="anonymous"
          draggable={false}
          className="absolute inset-0 m-auto max-h-full max-w-full object-contain"
        />
      </div>
      {/* Divider line + grab handle. Pointer-events on the line itself stay
          enabled so a precise grab on the handle works; the wider hit area
          is the whole container (drag-from-anywhere is the usual NLE feel). */}
      <div
        className="pointer-events-none absolute top-0 bottom-0 w-px bg-emerald-400/90 shadow-[0_0_4px_rgba(52,211,153,0.6)]"
        style={{ left: `${pct}%` }}
      >
        <div className="pointer-events-auto absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex h-7 w-7 cursor-ew-resize items-center justify-center rounded-full border-2 border-zinc-950 bg-emerald-400 text-[11px] font-bold text-zinc-950">
          ⇆
        </div>
      </div>
      <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
        Source
      </div>
      <div className="pointer-events-none absolute right-2 top-2 rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
        {compareLabel}
      </div>
      {onExit && (
        <button
          type="button"
          onClick={onExit}
          title="Exit compare"
          aria-label="exit compare"
          className="absolute right-2 bottom-2 rounded-md border border-zinc-800/80 bg-zinc-950/80 px-2 py-0.5 font-mono text-[10px] text-zinc-300 backdrop-blur-sm hover:border-emerald-600 hover:text-emerald-300"
        >
          exit compare
        </button>
      )}
    </div>
  );
}

function TransportButton({
  children,
  onClick,
  aria,
  tip,
}: {
  children: React.ReactNode;
  onClick: () => void;
  aria: string;
  tip: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={aria}
      title={tip}
      className="flex h-7 w-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300 transition-colors hover:border-zinc-600"
    >
      {/* aria-hidden: glyph is a visual icon; screen readers should read aria-label, not "black left-pointing pointer". */}
      <span aria-hidden="true">{children}</span>
    </button>
  );
}

const SPEEDS = [0.25, 0.5, 1, 2] as const;

function Transport({
  playing,
  loop,
  speed,
  activeIndex,
  frames,
  active,
  onPlayToggle,
  onPlayFromStart,
  onLoopToggle,
  onSpeedChange,
  onActiveIndex,
}: {
  playing: boolean;
  loop: boolean;
  speed: number;
  activeIndex: number;
  frames: PlateMeta[];
  active: PlateMeta;
  onPlayToggle: () => void;
  onPlayFromStart: () => void;
  onLoopToggle: () => void;
  onSpeedChange: (s: number) => void;
  onActiveIndex: (i: number) => void;
}) {
  const [speedOpen, setSpeedOpen] = useState(false);
  // Close-on-outside for the speed menu. Cheap, doesn't need Radix.
  useEffect(() => {
    if (!speedOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest("[data-speed-menu]")) setSpeedOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [speedOpen]);

  return (
    <div className="border-t border-zinc-800 bg-zinc-950/80 px-3 py-2">
      <div className="flex items-center gap-2">
        <TransportButton
          onClick={onPlayFromStart}
          aria="rewind to first frame and play"
          tip="Home"
        >
          ⏮
        </TransportButton>
        <TransportButton
          onClick={() => onActiveIndex(Math.max(0, activeIndex - 1))}
          aria="previous frame"
          tip="←"
        >
          ◂
        </TransportButton>
        <button
          onClick={onPlayToggle}
          aria-label={playing ? "pause" : "play"}
          className="flex h-8 w-10 items-center justify-center rounded-md bg-emerald-500 text-emerald-950 transition-colors hover:bg-emerald-400"
        >
          <span aria-hidden="true">{playing ? PAUSE_LABEL : PLAY_LABEL}</span>
        </button>
        <TransportButton
          onClick={() => onActiveIndex(Math.min(frames.length - 1, activeIndex + 1))}
          aria="next frame"
          tip="→"
        >
          ▸
        </TransportButton>
        <TransportButton
          onClick={() => onActiveIndex(frames.length - 1)}
          aria="last frame"
          tip="End"
        >
          ⏭
        </TransportButton>

        <span className="mx-1 h-5 w-px bg-zinc-800" />

        <button
          onClick={onLoopToggle}
          aria-pressed={loop}
          aria-label="toggle loop"
          title="L"
          className={[
            "flex h-7 w-7 items-center justify-center rounded-md border text-[11px] transition-colors",
            loop
              ? "border-emerald-700/60 bg-emerald-900/30 text-emerald-200"
              : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-300",
          ].join(" ")}
        >
          <span aria-hidden="true">⟲</span>
        </button>

        <div data-speed-menu className="relative">
          <button
            onClick={() => setSpeedOpen((v) => !v)}
            aria-expanded={speedOpen}
            aria-label="playback speed"
            className="flex h-7 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 font-mono text-[10.5px] text-zinc-300 hover:border-zinc-600"
          >
            {speed}×<span aria-hidden="true" className="text-[8px] opacity-70">{speedOpen ? "▴" : "▾"}</span>
          </button>
          {speedOpen && (
            <div
              role="menu"
              className="absolute bottom-full left-0 z-20 mb-1 flex flex-col gap-0.5 rounded-md border border-zinc-800 bg-zinc-950 p-1 shadow-lg"
            >
              {SPEEDS.map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    onSpeedChange(s);
                    setSpeedOpen(false);
                  }}
                  className={[
                    "flex h-6 w-14 items-center justify-center rounded font-mono text-[11px] transition-colors",
                    Math.abs(speed - s) < 0.001
                      ? "bg-emerald-900/30 text-emerald-200"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100",
                  ].join(" ")}
                >
                  {s}×
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-3 font-mono text-[10.5px] tabular-nums text-zinc-400">
          <span className="min-w-[60px] text-right">
            {active.frame_number !== null ? `frame ${active.frame_number}` : "still"}
          </span>
          <span className="min-w-[60px] text-right text-zinc-600">
            {activeIndex + 1} / {frames.length}
          </span>
        </div>
      </div>

      <input
        type="range"
        min={0}
        max={Math.max(0, frames.length - 1)}
        value={activeIndex}
        onChange={(e) => onActiveIndex(Number(e.target.value))}
        className="mt-2 w-full accent-emerald-500"
        disabled={frames.length <= 1}
      />
    </div>
  );
}
