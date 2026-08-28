"use client";

import { useEffect, useRef, useState } from "react";

import { plateUrl } from "@/lib/api";

export interface ManualMaskCanvasHandle {
  /** Export the painted mask as a base64-encoded PNG (no data: prefix).
   *  White = subject; the rest is transparent. Sized to the natural plate
   *  dimensions. */
  exportMaskBase64: () => string | null;
  /** True if the user laid down at least one stroke. */
  hasStrokes: () => boolean;
}

interface Props {
  plateId: string;
  width: number;
  height: number;
  ref?: React.Ref<ManualMaskCanvasHandle>;
}

type Tool = "brush" | "erase";

/**
 * In-place canvas mask painter. Loads the plate as the background of one
 * canvas; user paints on a second canvas above. Brush / erase / undo /
 * redo / clear. Exports the white-on-transparent mask as base64 PNG which
 * the parent component feeds into the propagate + clean_plate pipeline.
 *
 * No Pixi, no MaskPainter — completely self-contained HTML canvases so
 * pointer events are guaranteed to land.
 */
function ManualMaskCanvas(
  { plateId, width, height }: Props,
  ref: React.Ref<ManualMaskCanvasHandle>,
) {
  const bgRef = useRef<HTMLCanvasElement | null>(null);
  const maskRef = useRef<HTMLCanvasElement | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const [tool, setTool] = useState<Tool>("brush");
  const [brushSize, setBrushSize] = useState(60);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [strokeCount, setStrokeCount] = useState(0);
  // Undo / redo stacks hold ImageData snapshots of the mask canvas.
  const undoStack = useRef<ImageData[]>([]);
  const redoStack = useRef<ImageData[]>([]);
  const drawing = useRef(false);
  const lastPos = useRef<{ x: number; y: number } | null>(null);
  const [, force] = useState(0);

  // Load the plate image into the background canvas at the source's natural
  // dimensions so the mask matches the original resolution.
  useEffect(() => {
    const bg = bgRef.current;
    const mask = maskRef.current;
    if (!bg || !mask) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      // Use natural dimensions so the exported mask is at full resolution.
      bg.width = img.naturalWidth;
      bg.height = img.naturalHeight;
      mask.width = img.naturalWidth;
      mask.height = img.naturalHeight;
      const ctx = bg.getContext("2d");
      ctx?.drawImage(img, 0, 0);
      // Reset mask + history.
      const mctx = mask.getContext("2d");
      mctx?.clearRect(0, 0, mask.width, mask.height);
      undoStack.current = [];
      redoStack.current = [];
      setImageLoaded(true);
      setStrokeCount(0);
      paintPreview();
    };
    img.onerror = () => setImageLoaded(false);
    img.src = `${plateUrl(plateId)}/source`;
  }, [plateId]);

  // Re-render the preview canvas (background + transparent green overlay).
  const paintPreview = () => {
    const prev = previewRef.current;
    const bg = bgRef.current;
    const mask = maskRef.current;
    if (!prev || !bg || !mask) return;
    prev.width = bg.width;
    prev.height = bg.height;
    const ctx = prev.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, prev.width, prev.height);
    ctx.drawImage(bg, 0, 0);
    // Green-tinted overlay of the mask so the user sees what they painted.
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.globalCompositeOperation = "source-over";
    // Composite the mask through a hue-rotated source.
    const tmp = document.createElement("canvas");
    tmp.width = mask.width;
    tmp.height = mask.height;
    const tctx = tmp.getContext("2d");
    if (tctx) {
      tctx.drawImage(mask, 0, 0);
      tctx.globalCompositeOperation = "source-in";
      tctx.fillStyle = "rgb(52,211,153)";
      tctx.fillRect(0, 0, tmp.width, tmp.height);
      ctx.drawImage(tmp, 0, 0);
    }
    ctx.restore();
  };

  // Map pointer coords from the preview canvas's CSS box to the mask's
  // pixel coords.
  const mapToMask = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const prev = previewRef.current;
    const mask = maskRef.current;
    if (!prev || !mask) return null;
    const rect = prev.getBoundingClientRect();
    const xCss = clientX - rect.left;
    const yCss = clientY - rect.top;
    const x = (xCss / rect.width) * mask.width;
    const y = (yCss / rect.height) * mask.height;
    return { x, y };
  };

  const pushUndo = () => {
    const mask = maskRef.current;
    if (!mask) return;
    const ctx = mask.getContext("2d");
    if (!ctx) return;
    try {
      undoStack.current.push(ctx.getImageData(0, 0, mask.width, mask.height));
      if (undoStack.current.length > 20) undoStack.current.shift();
      redoStack.current = []; // any new stroke kills the redo trail
    } catch {
      /* getImageData can throw on tainted canvas — image is same-origin so fine */
    }
  };

  const stroke = (fromX: number, fromY: number, toX: number, toY: number) => {
    const mask = maskRef.current;
    if (!mask) return;
    const ctx = mask.getContext("2d");
    if (!ctx) return;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = brushSize;
    if (tool === "erase") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(255,255,255,1)";
    }
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.lineTo(toX, toY);
    ctx.stroke();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = mapToMask(e.clientX, e.clientY);
    if (!p) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pushUndo();
    drawing.current = true;
    lastPos.current = p;
    stroke(p.x, p.y, p.x, p.y); // dot at click
    paintPreview();
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const p = mapToMask(e.clientX, e.clientY);
    if (!p || !lastPos.current) return;
    stroke(lastPos.current.x, lastPos.current.y, p.x, p.y);
    lastPos.current = p;
    paintPreview();
  };
  const endStroke = (e?: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    drawing.current = false;
    lastPos.current = null;
    if (e) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    }
    setStrokeCount((c) => c + 1);
  };

  const onUndo = () => {
    const mask = maskRef.current;
    if (!mask || undoStack.current.length === 0) return;
    const ctx = mask.getContext("2d");
    if (!ctx) return;
    const cur = ctx.getImageData(0, 0, mask.width, mask.height);
    redoStack.current.push(cur);
    const prev = undoStack.current.pop()!;
    ctx.putImageData(prev, 0, 0);
    paintPreview();
    force((x) => x + 1);
  };
  const onRedo = () => {
    const mask = maskRef.current;
    if (!mask || redoStack.current.length === 0) return;
    const ctx = mask.getContext("2d");
    if (!ctx) return;
    const cur = ctx.getImageData(0, 0, mask.width, mask.height);
    undoStack.current.push(cur);
    const next = redoStack.current.pop()!;
    ctx.putImageData(next, 0, 0);
    paintPreview();
    force((x) => x + 1);
  };
  const onClear = () => {
    const mask = maskRef.current;
    if (!mask) return;
    pushUndo();
    const ctx = mask.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, mask.width, mask.height);
    paintPreview();
    setStrokeCount((c) => c + 1);
  };

  // Expose imperative handle.
  useEffect(() => {
    const handle: ManualMaskCanvasHandle = {
      exportMaskBase64: () => {
        const mask = maskRef.current;
        if (!mask) return null;
        // Bake into a white-on-black PNG (propagate handler expects greyscale
        // white = subject, black = bg).
        const out = document.createElement("canvas");
        out.width = mask.width;
        out.height = mask.height;
        const ctx = out.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "black";
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(mask, 0, 0);
        const dataUrl = out.toDataURL("image/png");
        const comma = dataUrl.indexOf(",");
        return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      },
      hasStrokes: () => strokeCount > 0,
    };
    if (typeof ref === "function") ref(handle);
    else if (ref && "current" in ref) (ref as React.MutableRefObject<ManualMaskCanvasHandle>).current = handle;
  }, [ref, strokeCount]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Tool palette */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <ToolButton
          active={tool === "brush"}
          onClick={() => setTool("brush")}
          color="rgb(52,211,153)"
        >
          🖌 Brush
        </ToolButton>
        <ToolButton
          active={tool === "erase"}
          onClick={() => setTool("erase")}
          color="rgb(248,113,113)"
        >
          🩹 Erase
        </ToolButton>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "0 12px",
            height: 32,
            border: "1px solid rgb(63,63,70)",
            borderRadius: 6,
            background: "rgb(24,24,27)",
          }}
        >
          <span style={{ fontSize: 11, color: "rgb(161,161,170)" }}>Size</span>
          <input
            type="range"
            min={4}
            max={200}
            value={brushSize}
            onChange={(e) => setBrushSize(Number(e.target.value))}
            style={{ width: 120, accentColor: "rgb(52,211,153)" }}
          />
          <span
            style={{
              fontFamily: "ui-monospace, SFMono-Regular, monospace",
              fontSize: 11,
              color: "rgb(244,244,245)",
              width: 32,
              textAlign: "right",
            }}
          >
            {brushSize}px
          </span>
        </div>
        <ToolButton onClick={onUndo} disabled={undoStack.current.length === 0}>
          ↶ Undo
        </ToolButton>
        <ToolButton onClick={onRedo} disabled={redoStack.current.length === 0}>
          ↷ Redo
        </ToolButton>
        <ToolButton onClick={onClear} disabled={strokeCount === 0}>
          ✕ Clear
        </ToolButton>
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 11, color: "rgb(161,161,170)" }}>
          {strokeCount === 0
            ? "Drag to paint the subject. Switch to Erase to fix mistakes."
            : `${strokeCount} stroke${strokeCount === 1 ? "" : "s"}`}
        </span>
      </div>

      {/* Canvas stack */}
      <div
        style={{
          position: "relative",
          width: "100%",
          maxWidth: width,
          aspectRatio: `${width} / ${height}`,
          background: "rgb(9,9,11)",
          border: "1px solid rgb(63,63,70)",
          borderRadius: 6,
          overflow: "hidden",
          margin: "0 auto",
        }}
      >
        {!imageLoaded && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "rgb(113,113,122)",
              fontSize: 12,
            }}
          >
            Loading frame…
          </div>
        )}
        {/* Hidden — used as data sources */}
        <canvas ref={bgRef} style={{ display: "none" }} />
        <canvas ref={maskRef} style={{ display: "none" }} />
        {/* Visible composite */}
        <canvas
          ref={previewRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          onPointerLeave={endStroke}
          style={{
            width: "100%",
            height: "100%",
            cursor: tool === "erase" ? "cell" : "crosshair",
            touchAction: "none",
          }}
        />
      </div>
    </div>
  );
}

function ToolButton({
  children,
  active,
  disabled,
  color,
  onClick,
}: {
  children: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  color?: string;
  onClick?: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        height: 32,
        padding: "0 14px",
        borderRadius: 6,
        border: active && color ? `1px solid ${color}` : "1px solid rgb(63,63,70)",
        background: active && color ? `${color}22` : "rgb(24,24,27)",
        color: disabled ? "rgb(82,82,91)" : active && color ? color : "rgb(228,228,231)",
        fontSize: 12,
        fontWeight: 600,
        cursor: disabled ? "not-allowed" : "pointer",
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </button>
  );
}

import { forwardRef } from "react";
export default forwardRef<ManualMaskCanvasHandle, Omit<Props, "ref">>(ManualMaskCanvas);
