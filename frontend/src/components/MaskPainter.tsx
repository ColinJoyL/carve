"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

export interface MaskPainterHandle {
  /** Returns the painted mask as a base64-encoded PNG (no data: prefix) at
   *  the painter's working resolution. White = subject, black = bg. */
  exportMaskBase64: () => string;
  /** Approximate foreground coverage of the painted mask, 0..1. Lets the
   *  caller distinguish "user hasn't touched the canvas yet" (≈ seed mask
   *  coverage) from "user erased everything" (≈ 0). */
  foregroundFraction: () => number;
  /** Clear the entire painted mask back to whatever was loaded. */
  clear: () => void;
  /** Undo the last stroke. No-op if there's nothing to undo. */
  undo: () => boolean;
  /** True if the user has drawn at least one stroke (paint or erase) since
   *  the painter mounted. Distinct from "has foreground": after a full erase
   *  there's no foreground but the user still meant to wipe the mask. */
  hasStrokes: () => boolean;
}

interface Props {
  /** Plate to paint over. We don't render this — the parent does — but we
   *  size our canvas to its natural dimensions (capped at maxSide). */
  plateUrl: string;
  /** Optional seed mask (alpha PNG). White pixels start "painted". */
  seedMaskUrl?: string | null;
  /** Brush radius in image-space pixels. */
  brushSize: number;
  /** "paint" adds white, "erase" subtracts. */
  mode: "paint" | "erase";
  /** Container clientWidth × clientHeight; we letterbox into this. */
  containerWidth: number;
  containerHeight: number;
  /** Cap the working canvas resolution. Pixel-perfect 4K painting is
   *  overkill for trimap generation; ViTMatte downscales anyway. */
  maxSide?: number;
}

/**
 * HTML-canvas-based mask painter. Sits on top of the Pixi viewer when active.
 * Coordinates are kept in image space; rendering is letterboxed into the
 * container area so the visual overlay aligns with the plate underneath.
 *
 * Strokes are stored as a stack of off-screen canvases for cheap undo. The
 * "live" mask is composited from base + stack each repaint.
 */
const MaskPainter = forwardRef<MaskPainterHandle, Props>(function MaskPainter(
  { plateUrl, seedMaskUrl, brushSize, mode, containerWidth, containerHeight, maxSide = 2048 },
  ref,
) {
  const displayRef = useRef<HTMLCanvasElement>(null);

  // Image-space dims of the working canvas (set after the plate loads).
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  // The "committed" mask we paint additional strokes on top of. New strokes
  // go into a separate canvas first so undo can drop the last one without
  // touching prior strokes.
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const strokeRef = useRef<HTMLCanvasElement | null>(null);
  // Undo stack: each entry is the *base* canvas snapshot before the stroke
  // started, so undo == restore the snapshot.
  const undoRef = useRef<HTMLCanvasElement[]>([]);

  const drawingRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const modeRef = useRef(mode);
  const sizeRef = useRef(brushSize);
  // Has the user actually painted/erased at least once since this MaskPainter
  // mounted? Lets MattePanel skip the painted-mask path entirely when the user
  // enabled Paint mode but never touched the canvas — using the SAM seed
  // directly is the correct fallback in that case.
  const hasStrokesRef = useRef(false);

  useEffect(() => {
    modeRef.current = mode;
    sizeRef.current = brushSize;
  }, [mode, brushSize]);

  // Load the plate to figure out working dimensions + seed the mask.
  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = plateUrl;
    img.onload = () => {
      if (cancelled) return;
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const base = document.createElement("canvas");
      base.width = w;
      base.height = h;
      const stroke = document.createElement("canvas");
      stroke.width = w;
      stroke.height = h;
      baseRef.current = base;
      strokeRef.current = stroke;
      undoRef.current = [];

      if (seedMaskUrl) {
        const seed = new Image();
        seed.crossOrigin = "anonymous";
        seed.src = seedMaskUrl;
        seed.onload = () => {
          if (cancelled) return;
          const ctx = base.getContext("2d");
          if (ctx) {
            ctx.drawImage(seed, 0, 0, w, h);
          }
          setDims({ w, h });
          requestAnimationFrame(repaint);
        };
        seed.onerror = () => {
          if (cancelled) return;
          setDims({ w, h });
          requestAnimationFrame(repaint);
        };
      } else {
        setDims({ w, h });
        requestAnimationFrame(repaint);
      }
    };
    return () => {
      cancelled = true;
    };
  }, [plateUrl, seedMaskUrl, maxSide]);

  // Render the displayed canvas at the container's letterboxed size.
  const layout = (() => {
    if (!dims) return null;
    // Fill the full source container so pointer events register anywhere
    // the artist can see the plate. PlateViewer fills the container too
    // (its sprite letterboxes inside Pixi's own world); aligning the
    // painter rect to the container means clicks anywhere in the visible
    // source row map correctly. The base canvas stays at plate aspect, so
    // painted-region coords are translated proportionally on stroke.
    //
    // Previously we letterboxed the overlay to the plate aspect (2.33),
    // which left a narrow middle strip on tall containers and made the
    // artist think paint was "only taking half".
    return { w: containerWidth, h: containerHeight, left: 0, top: 0 };
  })();

  // Repaint the visible canvas from base + stroke compositions. Reads dims
  // off the base canvas so it stays correct across state updates without
  // needing to capture `dims` from the render closure.
  const repaint = () => {
    const display = displayRef.current;
    const base = baseRef.current;
    const stroke = strokeRef.current;
    if (!display || !base || !stroke) return;
    const w = base.width;
    const h = base.height;
    if (w === 0 || h === 0) return;
    display.width = w;
    display.height = h;
    const ctx = display.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(base, 0, 0);
    ctx.drawImage(stroke, 0, 0);
  };

  // Container-relative pointer → image-space coords.
  const ptToImage = (clientX: number, clientY: number): { x: number; y: number } | null => {
    if (!layout || !dims || !displayRef.current) return null;
    const rect = displayRef.current.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    if (cx < 0 || cy < 0 || cx > rect.width || cy > rect.height) return null;
    return {
      x: (cx / rect.width) * dims.w,
      y: (cy / rect.height) * dims.h,
    };
  };

  // Stroke segment between two points so fast drags don't gap.
  const drawSegment = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const stroke = strokeRef.current;
    if (!stroke) return;
    const ctx = stroke.getContext("2d");
    if (!ctx) return;
    const r = Math.max(0.5, sizeRef.current / 2);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = r * 2;
    // Always draw opaquely on the stroke canvas; the per-pixel alpha
    // is what endStroke uses to composite into base. Setting destination-out
    // here (the old code path) tried to erase from an empty stroke canvas
    // every frame, leaving nothing for endStroke to apply -> erase did
    // nothing visible.
    ctx.globalCompositeOperation = "source-over";
    // Live-preview color: white for paint (adds to the green-tinted overlay),
    // red for erase (signals "this area is being removed"). Only the alpha
    // channel matters for the eventual destination-out comp in endStroke.
    ctx.strokeStyle = modeRef.current === "paint" ? "#ffffff" : "#ff4040";
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  };

  const beginStroke = (clientX: number, clientY: number) => {
    if (!dims) return;
    const p = ptToImage(clientX, clientY);
    if (!p) return;
    // Snapshot base so undo can restore it.
    const base = baseRef.current;
    const stroke = strokeRef.current;
    if (!base || !stroke) return;
    const snap = document.createElement("canvas");
    snap.width = base.width;
    snap.height = base.height;
    snap.getContext("2d")?.drawImage(base, 0, 0);
    undoRef.current.push(snap);
    hasStrokesRef.current = true;
    // Cap undo depth — 30 strokes is plenty for trimap work.
    if (undoRef.current.length > 30) undoRef.current.shift();

    // Clear the stroke canvas so this stroke is isolated.
    stroke.getContext("2d")?.clearRect(0, 0, stroke.width, stroke.height);
    drawingRef.current = true;
    lastPtRef.current = p;
    // Single-point dot at the start so taps register.
    drawSegment(p, p);
    repaint();
  };

  const extendStroke = (clientX: number, clientY: number) => {
    if (!drawingRef.current) return;
    const p = ptToImage(clientX, clientY);
    if (!p || !lastPtRef.current) return;
    drawSegment(lastPtRef.current, p);
    lastPtRef.current = p;
    repaint();
  };

  const endStroke = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    lastPtRef.current = null;
    // Composite stroke into base, then clear stroke. This way subsequent
    // strokes don't overwrite earlier ones via mode toggles.
    const base = baseRef.current;
    const stroke = strokeRef.current;
    if (!base || !stroke) return;
    const ctx = base.getContext("2d");
    if (!ctx) return;
    // Use the same comp op the stroke was drawn with so erase carries through.
    ctx.globalCompositeOperation =
      modeRef.current === "paint" ? "source-over" : "destination-out";
    ctx.drawImage(stroke, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    stroke.getContext("2d")?.clearRect(0, 0, stroke.width, stroke.height);
    repaint();
  };

  useImperativeHandle(
    ref,
    () => ({
      exportMaskBase64: () => {
        const base = baseRef.current;
        if (!base) return "";
        // Classify each pixel as foreground iff it's BOTH opaque AND bright.
        // Why both: a seed mask drawn from an opaque grayscale PNG (SAM's
        // cand_X.png / layer_NNN.png) lands on the canvas with alpha=255
        // everywhere — using alpha alone would mark the entire frame as
        // subject. Using luminance alone would miss erase strokes that
        // clear pixels via destination-out (rgb=0, alpha=0). Their
        // intersection captures paint and survives erase.
        const out = document.createElement("canvas");
        out.width = base.width;
        out.height = base.height;
        const inCtx = base.getContext("2d");
        const outCtx = out.getContext("2d");
        if (!inCtx || !outCtx) return "";
        const src = inCtx.getImageData(0, 0, base.width, base.height);
        const dst = outCtx.createImageData(base.width, base.height);
        for (let i = 0; i < src.data.length; i += 4) {
          const r = src.data[i];
          const g = src.data[i + 1];
          const b = src.data[i + 2];
          const a = src.data[i + 3];
          // Rec.601 luminance.
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const v = a > 32 && lum > 96 ? 255 : 0;
          dst.data[i] = v;
          dst.data[i + 1] = v;
          dst.data[i + 2] = v;
          dst.data[i + 3] = 255;
        }
        outCtx.putImageData(dst, 0, 0);
        const url = out.toDataURL("image/png");
        return url.split(",", 2)[1] ?? "";
      },
      foregroundFraction: () => {
        const base = baseRef.current;
        if (!base) return 0;
        const ctx = base.getContext("2d");
        if (!ctx) return 0;
        const data = ctx.getImageData(0, 0, base.width, base.height).data;
        // Cheap subsample — every 16th pixel is plenty to estimate coverage
        // for "is this canvas effectively empty?" decisions.
        let fg = 0;
        let n = 0;
        for (let i = 0; i < data.length; i += 4 * 16) {
          const a = data[i + 3];
          const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          if (a > 32 && lum > 96) fg++;
          n++;
        }
        return n > 0 ? fg / n : 0;
      },
      clear: () => {
        const base = baseRef.current;
        const stroke = strokeRef.current;
        if (!base || !stroke) return;
        base.getContext("2d")?.clearRect(0, 0, base.width, base.height);
        stroke.getContext("2d")?.clearRect(0, 0, stroke.width, stroke.height);
        undoRef.current = [];
        hasStrokesRef.current = true;  // user explicitly wiped — treat as touched
        repaint();
      },
      undo: () => {
        const base = baseRef.current;
        if (!base) return false;
        const last = undoRef.current.pop();
        if (!last) return false;
        const ctx = base.getContext("2d");
        if (!ctx) return false;
        ctx.clearRect(0, 0, base.width, base.height);
        ctx.drawImage(last, 0, 0);
        const stroke = strokeRef.current;
        stroke?.getContext("2d")?.clearRect(0, 0, stroke.width, stroke.height);
        if (undoRef.current.length === 0) hasStrokesRef.current = false;
        repaint();
        return true;
      },
      hasStrokes: () => hasStrokesRef.current,
    }),
    [],
  );

  if (!layout) {
    return (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[11px] text-zinc-500">
        Loading paint canvas…
      </div>
    );
  }

  return (
    <div
      className="absolute"
      style={{
        left: layout.left,
        top: layout.top,
        width: layout.w,
        height: layout.h,
        // Visually blend painted area with green tint so it reads as mask
        // rather than a solid white-out on top of the plate.
        mixBlendMode: "difference",
        // Hold the overlay at ~55%% so a full-frame seed (matte alpha
        // fallback) doesn'''t blot out the source plate — the artist still
        // needs to see what they'''re aiming the erase brush at.
        opacity: 0.75,
      }}
    >
      <canvas
        ref={displayRef}
        style={{
          width: "100%",
          height: "100%",
          cursor: mode === "erase" ? "cell" : "crosshair",
          // Greenify any white the brush lays down.
          filter:
            "drop-shadow(0 0 0 transparent) brightness(1) contrast(1) hue-rotate(85deg) saturate(1.4)",
          touchAction: "none",
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          (e.target as HTMLCanvasElement).setPointerCapture(e.pointerId);
          beginStroke(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => extendStroke(e.clientX, e.clientY)}
        onPointerUp={(e) => {
          (e.target as HTMLCanvasElement).releasePointerCapture(e.pointerId);
          endStroke();
        }}
        onPointerCancel={endStroke}
        onPointerLeave={endStroke}
      />
    </div>
  );
});

export default MaskPainter;
