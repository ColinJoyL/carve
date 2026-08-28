"use client";

import type { CursorReadout } from "@/components/PlateViewer";

interface Props {
  cursor: CursorReadout | null;
  plateWidth: number | null;
  plateHeight: number | null;
  gpuFreeGb: number | null;
  health: "ok" | "checking" | "down";
}

function rgbHex([r, g, b]: [number, number, number]) {
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

export default function StatusBar({ cursor, plateWidth, plateHeight, gpuFreeGb, health }: Props) {
  const dot = health === "ok" ? "bg-emerald-400" : health === "down" ? "bg-red-500" : "bg-amber-400";
  return (
    <div className="flex h-7 shrink-0 items-center gap-4 border-t border-zinc-800 bg-zinc-950 px-4 font-mono text-[11px] text-zinc-400">
      <div className="flex items-center gap-1.5">
        <span className={`inline-block h-1.5 w-1.5 rounded-full ${dot}`} />
        <span className="text-zinc-500">{health === "ok" ? "ready" : health === "checking" ? "checking" : "offline"}</span>
      </div>

      <span className="text-zinc-700">·</span>

      {plateWidth && plateHeight ? (
        <span>
          <span className="text-zinc-500">plate</span>{" "}
          <span className="text-zinc-200">{plateWidth}×{plateHeight}</span>
        </span>
      ) : (
        <span className="text-zinc-600">no plate</span>
      )}

      <span className="text-zinc-700">·</span>

      <span className="flex items-center gap-2">
        <span className="text-zinc-500">cursor</span>
        {cursor ? (
          <>
            <span className="text-zinc-200">{cursor.x}, {cursor.y}</span>
            <span className="flex items-center gap-1.5">
              <span
                className="inline-block h-3 w-3 rounded-sm border border-zinc-700"
                style={{ background: rgbHex(cursor.rgb) }}
              />
              <span className="text-zinc-200">{rgbHex(cursor.rgb)}</span>
            </span>
          </>
        ) : (
          <span className="text-zinc-600">—</span>
        )}
      </span>

      <span className="ml-auto flex items-center gap-3 text-zinc-500">
        <span>
          GPU{" "}
          <span className="text-zinc-200">
            H100
          </span>
          {gpuFreeGb !== null && (
            <>
              {" · "}
              <span className="text-zinc-200">{gpuFreeGb.toFixed(0)} GB free</span>
            </>
          )}
        </span>
      </span>
    </div>
  );
}
