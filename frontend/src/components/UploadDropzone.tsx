"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useDropzone } from "react-dropzone";
import { toast } from "sonner";

import { uploadPlate } from "@/lib/api";

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtRate(kbs: number): string {
  if (kbs >= 1024) return `${(kbs / 1024).toFixed(1)} MB/s`;
  return `${kbs} KB/s`;
}

interface FileProgress {
  name: string;
  pct: number;
  // "uploading" = bytes still flowing. "processing" = byte-upload done,
  // waiting for the server response (validation + index write). The XHR's
  // onload doesn't fire until the server replies, so without this we'd
  // sit at "100% · stuck-looking" for whatever the tunnel + backend take.
  status: "queued" | "uploading" | "processing" | "done" | "failed";
  bytes: number;
  total: number;
  startedAt?: number;
  plateId?: string;
  error?: string;
}

export default function UploadDropzone() {
  const router = useRouter();
  const [files, setFiles] = useState<FileProgress[]>([]);
  // Per-second tick so the "elapsed" + speed readouts stay live without
  // forcing re-renders from the upload progress callback (which can fire
  // dozens of times per second on a fast LAN).
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!files.some((f) => f.status === "uploading" || f.status === "processing")) return;
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, [files]);

  const onDrop = useCallback(
    async (incoming: File[]) => {
      if (incoming.length === 0) return;
      setFiles(
        incoming.map((f) => ({
          name: f.name,
          pct: 0,
          status: "queued" as const,
          bytes: 0,
          total: f.size,
        })),
      );

      const uploadedIds: string[] = [];
      for (let i = 0; i < incoming.length; i++) {
        const f = incoming[i];
        setFiles((cur) =>
          cur.map((p, idx) =>
            idx === i ? { ...p, status: "uploading", startedAt: Date.now() } : p,
          ),
        );
        try {
          const res = await uploadPlate(f, (pct, loaded) => {
            setFiles((cur) =>
              cur.map((p, idx) =>
                idx === i
                  ? {
                      ...p,
                      pct,
                      bytes: loaded ?? p.bytes,
                      // Once bytes-sent hits 100, flip to "processing" so the
                      // user knows the server is taking its turn rather than
                      // the upload being stuck.
                      status: pct >= 100 ? "processing" : "uploading",
                    }
                  : p,
              ),
            );
          });
          uploadedIds.push(res.plate_id);
          setFiles((cur) =>
            cur.map((p, idx) =>
              idx === i
                ? { ...p, pct: 100, status: "done", plateId: res.plate_id, bytes: p.total }
                : p,
            ),
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setFiles((cur) =>
            cur.map((p, idx) => (idx === i ? { ...p, status: "failed", error: msg } : p)),
          );
        }
      }

      // Single image → straight to its editor. Many images → library.
      if (uploadedIds.length === 1) {
        toast.success("Uploaded", { description: incoming[0].name });
        router.push(`/p/${uploadedIds[0]}`);
      } else if (uploadedIds.length > 1) {
        toast.success(`Uploaded ${uploadedIds.length} plates`, {
          description: "Opening library…",
        });
        router.push("/plates");
      } else {
        toast.error("No files uploaded successfully");
      }
    },
    [router],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "image/png": [".png"],
      "image/jpeg": [".jpg", ".jpeg"],
      "image/webp": [".webp"],
      "image/tiff": [".tif", ".tiff"],
      "image/bmp": [".bmp"],
      "image/x-exr": [".exr"],
    },
    multiple: true,
    disabled: files.some((f) => f.status === "uploading" || f.status === "queued"),
  });

  const busy = files.some(
    (f) => f.status === "uploading" || f.status === "queued" || f.status === "processing",
  );
  const done = files.length > 0 && !busy;
  const successCount = files.filter((f) => f.status === "done").length;
  const failCount = files.filter((f) => f.status === "failed").length;

  return (
    <div className="flex flex-col gap-3">
      <div
        {...getRootProps()}
        className={`group relative flex h-56 cursor-pointer flex-col items-center justify-center overflow-hidden rounded-2xl border text-center transition-all ${
          isDragActive
            ? "border-emerald-400 bg-emerald-500/10 ring-1 ring-emerald-400/40"
            : "border-zinc-800 bg-zinc-900/40 backdrop-blur-sm hover:border-zinc-600 hover:bg-zinc-900/70"
        }`}
      >
        <input {...getInputProps()} />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-3 rounded-xl border border-dashed border-zinc-700/60 transition-opacity group-hover:opacity-60"
        />

        {files.length === 0 && (
          <div className="relative flex flex-col items-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 transition-colors group-hover:border-emerald-500 group-hover:text-emerald-400">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path d="M9 2v9m0 0-3.5-3.5M9 11l3.5-3.5M3 14h12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </div>
            <p className="text-[15px] font-medium text-zinc-100">Drop plates here</p>
            <p className="mt-1.5 text-[12px] text-zinc-500">
              One or many · PNG · JPEG · TIFF · WebP · BMP · 200 MB each
            </p>
            <p className="mt-4 text-[11px] uppercase tracking-[0.18em] text-zinc-600">
              or click to choose
            </p>
          </div>
        )}

        {busy && (() => {
          const active = files.find(
            (f) => f.status === "uploading" || f.status === "processing",
          );
          const processing = active?.status === "processing";
          const now = nowMs;
          const speedKBs =
            active && active.startedAt && active.bytes > 0
              ? Math.round(active.bytes / 1024 / Math.max(0.5, (now - active.startedAt) / 1000))
              : null;
          // Tunnel hiccups: a 5 s+ pause with bytes still flowing or
          // server processing > 5 s without a response means the user
          // shouldn't be left guessing.
          const elapsed = active?.startedAt ? (now - active.startedAt) / 1000 : 0;
          const slowHint = processing && elapsed > 5;
          return (
            <div className="relative flex flex-col items-center">
              <p className="text-[13px] font-medium text-zinc-100">
                {processing ? "Processing on server" : "Uploading"}{" "}
                <span className="font-mono">
                  {successCount + 1} / {files.length}
                </span>
              </p>
              <p className="mt-1 max-w-md truncate text-[11px] text-zinc-500">
                {active?.name}
              </p>
              <div className="mt-3 h-1.5 w-72 overflow-hidden rounded-full bg-zinc-800">
                {processing ? (
                  // Indeterminate stripe while the server validates +
                  // writes — XHR's onload won't fire until that returns.
                  <div className="relative h-full overflow-hidden">
                    <div className="absolute inset-0 animate-[carve-pulse_1.6s_ease-in-out_infinite] bg-gradient-to-r from-zinc-800 via-emerald-500/70 to-zinc-800" />
                  </div>
                ) : (
                  <div
                    className="h-full bg-gradient-to-r from-emerald-400 to-emerald-500 transition-[width] duration-150 ease-out"
                    style={{
                      width: `${Math.round(
                        ((successCount + (active?.pct ?? 0) / 100) / files.length) * 100,
                      )}%`,
                    }}
                  />
                )}
              </div>
              {!processing && active && active.total > 0 && (
                <p className="mt-2 font-mono text-[10.5px] text-zinc-500">
                  {fmtBytes(active.bytes)} / {fmtBytes(active.total)}
                  {speedKBs !== null && ` · ${fmtRate(speedKBs)}`}
                </p>
              )}
              {processing && (
                <p className="mt-2 text-[10.5px] text-zinc-500">
                  Validating image + writing to storage…
                </p>
              )}
              {slowHint && (
                <p className="mt-1.5 text-[10.5px] text-amber-300/80">
                  Tunnel is slow today — hang tight, this still works.
                </p>
              )}
            </div>
          );
        })()}

        {done && (
          <div className="relative flex flex-col items-center">
            <p className="text-[14px] font-medium text-emerald-300">
              {successCount} uploaded{failCount > 0 && `, ${failCount} failed`}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">Opening…</p>
          </div>
        )}
      </div>

      {/* Per-file status mini-list, visible during/after a batch upload */}
      {files.length > 1 && (
        <div className="max-h-40 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 text-[11px]">
          {files.map((f, idx) => (
            <div key={idx} className="flex items-center justify-between gap-2 py-0.5">
              <span className="truncate text-zinc-300">{f.name}</span>
              <span className="shrink-0 font-mono">
                {f.status === "done" && <span className="text-emerald-400">✓</span>}
                {f.status === "failed" && <span className="text-red-400" title={f.error}>✗</span>}
                {f.status === "uploading" && <span className="text-amber-400">{f.pct}%</span>}
                {f.status === "queued" && <span className="text-zinc-600">queued</span>}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
