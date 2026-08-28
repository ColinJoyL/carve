"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  projectExportUrl,
  sequenceExportSplineUrl,
  sequenceExportUrl,
} from "@/lib/api";

/** Cross-origin downloads: Chrome ignores `<a download>` when the file is
 *  on a different origin (Vercel → tunneled API), so it just navigates the
 *  tab instead of triggering a save. Fetching as a blob + creating a same-
 *  origin object URL gives us a download that actually saves the zip.
 *  Mirrors the pattern we landed on for the /erase page download button. */
async function blobDownload(href: string, filename: string): Promise<void> {
  const id = toast.loading(`Preparing ${filename}…`, {
    description: "Streaming from the API — large exports take a moment.",
  });
  try {
    const res = await fetch(href);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast.success(`Downloaded ${filename}`, { id });
  } catch (e) {
    toast.error("Download failed", {
      id,
      description: (e as Error).message,
    });
  }
}

interface Props {
  /** Selected sequence id. When null the per-sequence export rows are
   *  disabled, but the project archive option remains available. */
  sequenceId: string | null;
  /** Project id — drives the "Download whole project" option. Always
   *  available; bundles every sequence + every kind + a manifest. */
  projectId: string;
}

/**
 * Top-bar export popover. Three groups:
 *   • This sequence — hard-edge alpha, source plates, animated spline
 *   • Whole project — manifest-zip of every sequence + every output kind
 *
 * Popover closes on outside-click or Escape. Each row is an `<a download>`
 * pointing at a streaming-zip endpoint, so big sequences don't pin RAM.
 */
export default function ExportMenu({ sequenceId, projectId }: Props) {
  const [open, setOpen] = useState(false);
  const [hardFormat, setHardFormat] = useState<"exr" | "png">("exr");
  const [splineFormat, setSplineFormat] = useState<"svg" | "nuke">("svg");
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Always enabled — there's at least the project archive option even
  // when no sequence is selected.
  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="Export"
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-md border border-emerald-700/60 bg-emerald-900/30 px-3 py-1 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
      >
        Export
        <span aria-hidden className="text-[10px] opacity-70">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-30 mt-1.5 w-80 rounded-lg border border-zinc-800 bg-zinc-950 p-3 shadow-2xl shadow-black/60"
        >
          {/* ── Per-sequence group ─────────────────────────────────── */}
          <h4 className="mb-2 text-[10px] uppercase tracking-[0.18em] text-emerald-400/80">
            This sequence
          </h4>
          {sequenceId ? (
            <div className="flex flex-col gap-2">
              <ExportRow
                label="Matte"
                sub="Alpha plate · DCC-ready"
                href={sequenceExportUrl(sequenceId, "matte", hardFormat, 4, projectId)}
                filename={`${sequenceId}_matte_${hardFormat}.zip`}
                formats={[
                  { value: "exr", label: "EXR ####" },
                  { value: "png", label: "PNG ####" },
                ]}
                value={hardFormat}
                onChange={(v) => setHardFormat(v as "exr" | "png")}
              />
              <ExportRow
                label="Source plates"
                sub="Original frames · keeps extension"
                href={sequenceExportUrl(sequenceId, "source", "auto", 4, projectId)}
                filename={`${sequenceId}_source.zip`}
              />
              <ExportRow
                label="Animated spline"
                sub="LK-tracked roto"
                href={sequenceExportSplineUrl(sequenceId, splineFormat, 64, "lk", projectId)}
                filename={`${sequenceId}_spline.${splineFormat === "nuke" ? "nk" : "svg"}`}
                formats={[
                  { value: "svg", label: "SVG · AE" },
                  { value: "nuke", label: "Nuke .nk" },
                ]}
                value={splineFormat}
                onChange={(v) => setSplineFormat(v as "svg" | "nuke")}
              />
            </div>
          ) : (
            <p className="rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[10.5px] leading-snug text-zinc-500">
              Pick a sequence on the left to enable per-sequence exports.
            </p>
          )}

          {/* ── Whole-project group ────────────────────────────────── */}
          <h4 className="mb-2 mt-3 text-[10px] uppercase tracking-[0.18em] text-emerald-400/80">
            Whole project
          </h4>
          <div className="flex flex-col gap-2">
            <ExportRow
              label="Project archive"
              sub="All sequences + outputs + manifest"
              href={projectExportUrl(projectId)}
              filename={`carve_project_${projectId}.zip`}
            />
          </div>

          <p className="mt-2 text-[10.5px] leading-snug text-zinc-500">
            Spline uses Lucas-Kanade tracking — point i is the same physical
            location across frames. Project archive groups outputs by kind
            inside each sequence folder. Job results auto-prune after 14 days —
            re-export anything you want to keep.
          </p>
        </div>
      )}
    </div>
  );
}

function ExportRow<T extends string>({
  label,
  sub,
  href,
  filename,
  formats,
  value,
  onChange,
}: {
  label: string;
  sub: string;
  href: string;
  /** Suggested filename for the saved file. Required because the API
   *  endpoint URL has query params (`?kind=matte&format=exr`) that don't
   *  produce a sane default. */
  filename: string;
  formats?: { value: T; label: string }[];
  value?: T;
  onChange?: (v: T) => void;
}) {
  const [busy, setBusy] = useState(false);
  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await blobDownload(href, filename);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-stretch gap-1.5">
      <button
        type="button"
        onClick={onClick}
        disabled={busy}
        className="flex flex-1 flex-col items-start rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-left transition-colors hover:border-emerald-500/60 hover:bg-zinc-900/80 disabled:cursor-progress disabled:opacity-60"
      >
        <span className="text-[11.5px] font-medium text-zinc-100">
          {busy ? `Preparing ${label}…` : label}
        </span>
        <span className="font-mono text-[10px] text-zinc-500">{sub}</span>
      </button>
      {formats && value !== undefined && onChange && (
        <select
          value={value}
          onChange={(e) => onChange(e.target.value as T)}
          aria-label={`${label} format`}
          className="w-24 shrink-0 rounded-md border border-zinc-800 bg-zinc-900 px-1 text-[10.5px] text-zinc-200 hover:border-zinc-600 focus:border-emerald-600 focus:outline-none"
        >
          {formats.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
