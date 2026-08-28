"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useDropzone } from "react-dropzone";
import { toast } from "sonner";

import {
  createProject,
  uploadVideo,
  uploadVideoChunked,
  type VideoUploadResponse,
} from "@/lib/api";

// Cloudflared can truncate single-shot multipart bodies above ~15 MB
// even though bytes complete on the wire — FastAPI then rejects with
// "There was an error parsing the body" (closing boundary missing).
// Use chunked upload (5 MB chunks, retry per chunk) for anything bigger.
const CHUNK_THRESHOLD_BYTES = 15 * 1024 * 1024;

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtRate(kbs: number): string {
  if (kbs >= 1024) return `${(kbs / 1024).toFixed(1)} MB/s`;
  return `${kbs} KB/s`;
}

type Status = "idle" | "uploading" | "processing" | "done" | "failed";

/**
 * Drag-drop video upload — separate from the image UploadDropzone so the
 * existing image flow stays untouched. Pipes the file through /upload/video
 * (or chunked /upload/video/init|chunk|finalize for files > 80 MB), which
 * extracts frames at the project's FPS and creates a sequence. On success
 * navigates straight to /sequences/[id] where the user paints a mask,
 * runs Propagate, then Clean plate.
 */
export default function UploadVideoDropzone() {
  const router = useRouter();
  const [status, setStatus] = useState<Status>("idle");
  const [name, setName] = useState<string | null>(null);
  const [pct, setPct] = useState(0);
  const [bytes, setBytes] = useState(0);
  const [total, setTotal] = useState(0);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Per-second tick so the "elapsed" + speed readouts stay live without
  // re-rendering from the (potentially many-times-a-second) progress cb.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (status !== "uploading" && status !== "processing") return;
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, [status]);

  const reset = () => {
    setStatus("idle");
    setName(null);
    setPct(0);
    setBytes(0);
    setTotal(0);
    setStartedAt(null);
    setError(null);
  };

  const onDrop = useCallback(
    async (incoming: File[]) => {
      if (incoming.length === 0) return;
      const f = incoming[0];
      setName(f.name);
      setTotal(f.size);
      setPct(0);
      setBytes(0);
      setError(null);
      setStartedAt(Date.now());
      setStatus("uploading");

      const onProgress = (p: number, loaded?: number) => {
        setPct(p);
        if (loaded != null) setBytes(loaded);
        // Once bytes-sent hits 100, flip to "processing" so the user
        // knows the server is doing ffmpeg work, not that the upload stalled.
        if (p >= 100) setStatus("processing");
      };

      try {
        // Create a new project named after the video so each upload gets
        // its own workspace — same UX as image-segmentation projects.
        // Strip extension + sanitize to keep names tidy.
        const projectName = f.name.replace(/\.[^.]+$/, "").slice(0, 200) || "Video clean plate";
        const project = await createProject({ name: projectName });

        let res: VideoUploadResponse;
        if (f.size > CHUNK_THRESHOLD_BYTES) {
          res = await uploadVideoChunked(f, onProgress, project.id);
        } else {
          res = await uploadVideo(f, onProgress, project.id);
        }
        setStatus("done");
        toast.success(`Extracted ${res.n_frames} frames @ ${res.fps} fps`, {
          description: `Opening project "${projectName}"…`,
        });
        // Land in the rich project UI — library rail + Auto/Prompt/Search/Matte
        // tabs + per-frame editor, same as the image-segmentation workspace.
        router.push(`/projects/${encodeURIComponent(project.id)}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        setStatus("failed");
        toast.error("Video upload failed", { description: msg });
      }
    },
    [router],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    // Mirrors backend ALLOWED_VIDEO_MIMES + ALLOWED_VIDEO_EXTS. Some
    // browsers send unexpected MIMEs for .mov (e.g. "application/octet-
    // stream"), so we also list the extensions so react-dropzone's
    // file-type fallback accepts them.
    accept: {
      "video/mp4": [".mp4", ".m4v"],
      "video/quicktime": [".mov"],
      "video/x-matroska": [".mkv"],
      "video/webm": [".webm"],
    },
    multiple: false,
    disabled: status === "uploading" || status === "processing",
  });

  const busy = status === "uploading" || status === "processing";
  const elapsedS = startedAt ? (nowMs - startedAt) / 1000 : 0;
  const speedKBs =
    bytes > 0 && elapsedS > 0.5
      ? Math.round(bytes / 1024 / Math.max(0.5, elapsedS))
      : null;
  const slowHint = status === "processing" && elapsedS > 8;

  return (
    <div className="flex flex-col gap-3">
      <div
        {...getRootProps()}
        className={`group relative flex h-56 cursor-pointer flex-col items-center justify-center overflow-hidden rounded-2xl border text-center transition-all ${
          isDragActive
            ? "border-amber-400 bg-amber-500/10 ring-1 ring-amber-400/40"
            : "border-zinc-800 bg-zinc-900/40 backdrop-blur-sm hover:border-zinc-600 hover:bg-zinc-900/70"
        } ${busy ? "cursor-wait" : ""}`}
      >
        <input {...getInputProps()} />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-3 rounded-xl border border-dashed border-zinc-700/60 transition-opacity group-hover:opacity-60"
        />

        {status === "idle" && (
          <div className="relative flex flex-col items-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 transition-colors group-hover:border-amber-500 group-hover:text-amber-400">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path
                  d="M2.5 4.5h9v9h-9zm9 1.5 4-1.5v7l-4-1.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <p className="text-[15px] font-medium text-zinc-100">Drop a video here</p>
            <p className="mt-1.5 text-[12px] text-zinc-500">
              MP4 · MOV · MKV · WebM · M4V
            </p>
            <p className="mt-1 text-[11px] text-zinc-600">
              ffmpeg extracts frames → sequence → Propagate → Clean plate
            </p>
            <p className="mt-3 text-[11px] uppercase tracking-[0.18em] text-zinc-600">
              or click to choose
            </p>
          </div>
        )}

        {busy && (
          <div className="relative flex flex-col items-center">
            <p className="text-[13px] font-medium text-zinc-100">
              {status === "processing"
                ? "Extracting frames on server"
                : "Uploading video"}
            </p>
            <p className="mt-1 max-w-md truncate text-[11px] text-zinc-500">
              {name}
            </p>
            <div className="mt-3 h-1.5 w-72 overflow-hidden rounded-full bg-zinc-800">
              {status === "processing" ? (
                // Indeterminate stripe while ffmpeg + plate-index writes run.
                <div className="relative h-full overflow-hidden">
                  <div className="absolute inset-0 animate-[carve-pulse_1.6s_ease-in-out_infinite] bg-gradient-to-r from-zinc-800 via-amber-500/70 to-zinc-800" />
                </div>
              ) : (
                <div
                  className="h-full bg-gradient-to-r from-amber-400 to-amber-500 transition-[width] duration-150 ease-out"
                  style={{ width: `${pct}%` }}
                />
              )}
            </div>
            {status === "uploading" && total > 0 && (
              <p className="mt-2 font-mono text-[10.5px] text-zinc-500">
                {fmtBytes(bytes)} / {fmtBytes(total)}
                {speedKBs !== null && ` · ${fmtRate(speedKBs)}`}
              </p>
            )}
            {status === "processing" && (
              <p className="mt-2 text-[10.5px] text-zinc-500">
                Decoding frames with ffmpeg…
              </p>
            )}
            {slowHint && (
              <p className="mt-1.5 text-[10.5px] text-amber-300/80">
                Long clip — frame extraction scales with duration × fps.
              </p>
            )}
          </div>
        )}

        {status === "done" && (
          <div className="relative flex flex-col items-center">
            <p className="text-[14px] font-medium text-amber-300">Uploaded</p>
            <p className="mt-1 text-[11px] text-zinc-500">Opening sequence…</p>
          </div>
        )}

        {status === "failed" && (
          <div className="relative flex flex-col items-center gap-1.5">
            <p className="text-[13px] font-medium text-red-300">Upload failed</p>
            <p className="max-w-md text-[10.5px] leading-snug text-zinc-500">
              {error}
            </p>
            <button
              onClick={(e) => {
                e.stopPropagation();
                reset();
              }}
              className="mt-1 rounded-md border border-zinc-700 bg-zinc-900/60 px-2 py-1 text-[10px] text-zinc-300 hover:border-zinc-600 hover:text-zinc-100"
            >
              Try again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
