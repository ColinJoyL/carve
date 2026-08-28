"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";

import {
  deleteSequence,
  plateUrl,
  uploadPlate,
  uploadVideo,
  uploadVideoChunked,
  type SequenceMeta,
} from "@/lib/api";
import { confirmAction } from "@/lib/confirm";

export interface LibrarySelection {
  kind: "sequence" | "still";
  id: string;
}

interface Props {
  sequences: SequenceMeta[];
  selected: LibrarySelection | null;
  onSelect: (sel: LibrarySelection) => void;
  /** Refresh callback after a delete so the parent can reload the project. */
  onChanged: () => void;
  /** Project's nominal frame rate, surfaced in the metadata block per the
   *  lead's brief: "resolution, format, aspect ratio, frame rate". */
  projectFps: number;
  /** Project id — the upload widget needs this so dropped plates land in
   *  the right project rather than the Default fallback. */
  projectId: string;
  /** Collapsed state lives in the parent so the layout column-widths can
   *  respond. The rail handles its own visual rendering. */
  collapsed: boolean;
  onToggleCollapse: () => void;
}

// Accept video MIMEs the backend's ALLOWED_VIDEO_MIMES list will accept.
const VIDEO_MIMES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/x-matroska",
  "video/webm",
]);
// Image extensions used when the browser doesn't report a useful MIME
// (folder picker / drag-drop of files without extensions sometimes don't).
const IMAGE_EXT = /\.(png|jpe?g|webp|tiff?|bmp|exr)$/i;
const VIDEO_EXT = /\.(mp4|mov|mkv|webm)$/i;

/**
 * Compact accordion-style library. Each sequence/still is a one-line row by
 * default; clicking expands its metadata AND selects it. Only one item is
 * expanded at a time so the rail stays scannable when there are 40+ items.
 * Lead's brief: "make sequences in a dropdown, show only the selected".
 */
export default function LibraryRail({
  sequences,
  selected,
  onSelect,
  onChanged,
  projectFps,
  projectId,
  collapsed,
  onToggleCollapse,
}: Props) {
  if (collapsed) {
    // 40 px strip with sequence numbers stacked vertically. Click a number
    // to load that sequence; click the chevron to expand the rail. Keeps
    // the centre viewer 240 px wider when the artist is heads-down on a
    // single sequence.
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center gap-2 border-r border-zinc-800 bg-zinc-950/80 py-2">
        <button
          onClick={onToggleCollapse}
          aria-label="Expand library"
          title="Expand library"
          className="flex h-7 w-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-400 transition-colors hover:border-emerald-600 hover:text-emerald-300"
        >
          ▸
        </button>
        <div className="mt-1 flex flex-col gap-1.5">
          {sequences.map((s, i) => {
            const active = selected?.kind === "sequence" && selected.id === s.id;
            return (
              <button
                key={s.id}
                onClick={() => onSelect({ kind: "sequence", id: s.id })}
                aria-label={`Load sequence ${s.id}`}
                title={`${s.id} · ${s.n_frames} frames`}
                className={[
                  "flex h-7 w-7 items-center justify-center rounded-md border font-mono text-[11px] font-medium transition-colors",
                  active
                    ? "border-emerald-500 bg-emerald-950/40 text-emerald-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200",
                ].join(" ")}
              >
                {i + 1}
              </button>
            );
          })}
        </div>
      </aside>
    );
  }

  return (
    <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-r border-zinc-800 bg-zinc-950/80">
      <header className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
        <div>
          <h3 className="text-[10.5px] uppercase tracking-[0.18em] text-zinc-500">
            Library
          </h3>
          <p className="mt-0.5 text-[10.5px] text-zinc-600">
            Drop frames or video to begin.
          </p>
        </div>
        <button
          onClick={onToggleCollapse}
          aria-label="Collapse library"
          title="Collapse library"
          className="flex h-6 w-6 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-500 hover:border-zinc-600 hover:text-zinc-200"
        >
          ◂
        </button>
      </header>

      <UploadDropZone
        projectId={projectId}
        projectFps={projectFps}
        onChanged={onChanged}
        existingSequences={sequences.map((s) => s.id)}
      />

      <div className="flex flex-1 flex-col gap-4 p-3">
        <Group title={`Sequences · ${sequences.length}`}>
          {sequences.length === 0 ? (
            <Empty label="Drop a numbered frame range (e.g. shot.0001.jpg) or a video — they auto-group as a sequence." />
          ) : (
            sequences.map((s) => (
              <SequenceRow
                key={s.id}
                seq={s}
                selected={selected?.kind === "sequence" && selected.id === s.id}
                onSelect={() => onSelect({ kind: "sequence", id: s.id })}
                onChanged={onChanged}
                projectFps={projectFps}
                projectId={projectId}
              />
            ))
          )}
        </Group>
      </div>
    </aside>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h4 className="text-[10px] uppercase tracking-[0.16em] text-emerald-400/80">
        {title}
      </h4>
      <div className="flex flex-col gap-1">{children}</div>
    </section>
  );
}

/**
 * Drop-zone + file/folder/video picker that lives at the top of the rail.
 * Users were asking "how do I add images here?" — the answer is now visible
 * the moment they open the project view, instead of having to find the
 * separate /plates page.
 *
 * Three intake paths share one normalising pipeline:
 *   • Drag-drop image/video files
 *   • "Pick files" — opens an image multi-select (also accepts videos)
 *   • "Pick folder" — webkitdirectory; for sequences delivered as a directory
 *
 * After collecting File objects we partition them by kind:
 *   • image → POST /upload one at a time
 *   • video → POST /upload/video (server runs ffmpeg + creates a sequence)
 *
 * For images we also run a lightweight sequence-integrity check up-front
 * (lead's brief #130): every file matches the `<stem>.NNNN.<ext>` pattern,
 * all share the same stem + extension, and we warn the user if the run is
 * non-contiguous before submitting — better to flag a missing frame than to
 * silently upload a broken sequence.
 */
type UploadItemStatus = "pending" | "uploading" | "done" | "error";
interface UploadItem {
  id: string;
  name: string;
  kind: "image" | "video";
  /** 0–100. For images we drive this from xhr.upload.onprogress; for
   *  videos we ALSO drive it from upload progress (server-side ffmpeg is
   *  fast enough that holding the bar at 100 % during decode is honest). */
  pct: number;
  status: UploadItemStatus;
  /** Set when status === "error" — surfaced inline next to the bar. */
  error?: string;
}

export function UploadDropZone({
  projectId,
  projectFps,
  onChanged,
  existingSequences = [],
}: {
  projectId: string;
  projectFps: number;
  onChanged: () => void;
  /** Sequence ids that already live in this project. Used to route dropped
   *  files into the right place: a file whose detected stem matches one of
   *  these gets uploaded with target_sequence_id so the backend renumbers
   *  it to max+1 instead of creating a duplicate frame. */
  existingSequences?: string[];
}) {
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<UploadItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  const patch = (id: string, p: Partial<UploadItem>) =>
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...p } : it)));

  const handleFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const images: File[] = [];
    const videos: File[] = [];
    const skipped: string[] = [];
    for (const f of files) {
      if (VIDEO_MIMES.has(f.type) || VIDEO_EXT.test(f.name)) {
        videos.push(f);
      } else if (f.type.startsWith("image/") || IMAGE_EXT.test(f.name)) {
        images.push(f);
      } else {
        skipped.push(f.name);
      }
    }
    if (skipped.length > 0) {
      toast.warning(`Skipped ${skipped.length} unsupported file(s)`, {
        description: skipped.slice(0, 3).join(", ") + (skipped.length > 3 ? "…" : ""),
      });
    }
    if (images.length === 0 && videos.length === 0) return;

    // Hydrate the queue UP-FRONT so the user sees every pending file
    // immediately. Status flips per file as we work through the loop.
    const newItems: UploadItem[] = [
      ...videos.map<UploadItem>((v) => ({
        id: `v-${crypto.randomUUID()}`,
        name: v.name,
        kind: "video",
        pct: 0,
        status: "pending",
      })),
      ...images.map<UploadItem>((img) => ({
        id: `i-${crypto.randomUUID()}`,
        name: img.name,
        kind: "image",
        pct: 0,
        status: "pending",
      })),
    ];
    setItems(newItems);
    setBusy(true);

    try {
      if (images.length >= 2) {
        const check = sequenceIntegrity(images);
        if (check.issue) {
          toast.warning("Sequence integrity check", { description: check.issue });
        }
      }

      let successCount = 0;
      let failureCount = 0;

      // Videos first — each one creates a sequence on its own. Files
      // bigger than ~50 MB use the chunked upload path; the Cloudflare
      // quick-tunnel reliably drops single-request bodies past a few
      // hundred MB, so splitting client-side bounds each request and
      // gives us per-chunk retry on transient drops.
      const CHUNK_THRESHOLD = 50 * 1024 * 1024;
      for (let i = 0; i < videos.length; i += 1) {
        const v = videos[i];
        const id = newItems[i].id;
        patch(id, { status: "uploading", pct: 0 });
        try {
          const uploader = v.size > CHUNK_THRESHOLD ? uploadVideoChunked : uploadVideo;
          const res = await uploader(
            v,
            (pct) => patch(id, { pct }),
            projectId,
            projectFps,
          );
          patch(id, { status: "done", pct: 100 });
          toast.success(`Extracted ${res.n_frames} frames from ${v.name}`, {
            description: `Sequence ${res.sequence_id} @ ${res.fps} fps`,
          });
          successCount += res.n_frames;
        } catch (err) {
          failureCount += 1;
          patch(id, { status: "error", error: (err as Error).message });
        }
      }

      // Images — fire serially. Each gets its own xhr-driven progress so
      // a 200-frame drop streams visible per-bar progress instead of one
      // long blocking status line.
      //
      // Smart routing: if a filename parses to an existing sequence in
      // THIS project, send it with target_sequence_id so the backend
      // renumbers to max+1 — dropping `sample_02.jpg` into a project
      // that already has sample frames 1-5 cleanly extends to frame 6
      // instead of creating a duplicate at frame 2.
      const knownSeqs = new Set(existingSequences);
      for (let i = 0; i < images.length; i += 1) {
        const img = images[i];
        const id = newItems[videos.length + i].id;
        patch(id, { status: "uploading", pct: 0 });
        try {
          const parsedSeq = detectSequenceStem(img.name);
          const target =
            parsedSeq && knownSeqs.has(parsedSeq) ? parsedSeq : null;
          await uploadPlate(
            img,
            (pct) => patch(id, { pct }),
            projectId,
            target ? { targetSequenceId: target } : undefined,
          );
          patch(id, { status: "done", pct: 100 });
          successCount += 1;
        } catch (err) {
          failureCount += 1;
          patch(id, { status: "error", error: (err as Error).message });
        }
      }

      if (successCount > 0) {
        toast.success(
          `Uploaded ${successCount} plate(s)` +
            (failureCount > 0 ? ` (${failureCount} failed)` : ""),
        );
        onChanged();
      }
    } finally {
      setBusy(false);
      // Keep the completed list visible briefly so the artist gets
      // confirmation, then clear so the queue is fresh next drop.
      setTimeout(() => setItems((prev) => prev.filter((it) => it.status === "error")), 2500);
    }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (busy) return;
    const files = Array.from(e.dataTransfer.files);
    await handleFiles(files);
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!busy) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={`mx-3 mt-3 rounded-md border border-dashed p-2 transition-colors ${
        dragging
          ? "border-emerald-400 bg-emerald-950/30"
          : "border-zinc-800 bg-zinc-900/30"
      }`}
    >
      <p className="px-1 text-center text-[10.5px] leading-snug text-zinc-400">
        {dragging ? "Drop to upload" : "Drop a video or numbered frames here — starts a new sequence"}
      </p>
      <p className="mt-0.5 px-1 text-center text-[10px] leading-snug text-zinc-600">
        To add frames to an existing sequence, expand it below and click <span className="text-zinc-400">+ Add frames</span>.
      </p>
      <div className="mt-1.5 grid grid-cols-3 gap-1">
        <PickerButton
          label="Files"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
        />
        <PickerButton
          label="Folder"
          onClick={() => folderInputRef.current?.click()}
          disabled={busy}
        />
        <PickerButton
          label="Video"
          onClick={() => videoInputRef.current?.click()}
          disabled={busy}
        />
      </div>
      {items.length > 0 && <UploadQueue items={items} />}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.exr,video/mp4,video/quicktime,video/x-matroska,video/webm"
        multiple
        hidden
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          await handleFiles(files);
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        // webkitdirectory is the only way to pick a folder from a browser.
        // Non-standard but supported in every major browser.
        // @ts-expect-error - non-standard React prop name
        webkitdirectory=""
        multiple
        hidden
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          await handleFiles(files);
        }}
      />
      <input
        ref={videoInputRef}
        type="file"
        accept="video/mp4,video/quicktime,video/x-matroska,video/webm"
        hidden
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          await handleFiles(files);
        }}
      />
    </div>
  );
}

function UploadQueue({ items }: { items: UploadItem[] }) {
  // The queue can balloon to 200+ items on a sequence drop. Cap visible
  // rows + show a "+N more" footer so the rail doesn't grow off-screen.
  const VISIBLE = 5;
  const visible = items.slice(0, VISIBLE);
  const overflow = items.length - visible.length;
  const totalPct = Math.round(
    items.reduce((acc, it) => acc + it.pct, 0) / items.length,
  );
  const errors = items.filter((it) => it.status === "error").length;

  return (
    <div className="mt-2 rounded border border-zinc-800 bg-zinc-950/60 p-2">
      <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
        <span className="text-zinc-400">
          {items.filter((it) => it.status === "done").length} / {items.length}
        </span>
        <span className={errors > 0 ? "text-red-400" : "text-emerald-300"}>
          {errors > 0 ? `${errors} failed` : `${totalPct}%`}
        </span>
      </div>
      <div className="flex flex-col gap-1">
        {visible.map((it) => (
          <UploadRow key={it.id} item={it} />
        ))}
        {overflow > 0 && (
          <p className="px-1 font-mono text-[10px] text-zinc-500">+ {overflow} more</p>
        )}
      </div>
    </div>
  );
}

function UploadRow({ item }: { item: UploadItem }) {
  const dot =
    item.status === "done"
      ? "bg-emerald-400"
      : item.status === "error"
        ? "bg-red-500"
        : item.status === "uploading"
          ? "bg-amber-400"
          : "bg-zinc-700";
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5 font-mono text-[10px]">
        <span aria-hidden className={`inline-block h-1.5 w-1.5 rounded-full ${dot}`} />
        <span className="truncate text-zinc-300" title={item.name}>
          {item.name}
        </span>
        {item.kind === "video" && (
          <span className="rounded bg-zinc-800 px-1 text-[9px] uppercase tracking-wider text-zinc-400">
            video
          </span>
        )}
        <span className="ml-auto text-zinc-500">
          {item.status === "error" ? "err" : `${item.pct}%`}
        </span>
      </div>
      <div className="h-0.5 overflow-hidden rounded-full bg-zinc-900">
        <div
          className={[
            "h-full transition-all duration-150",
            item.status === "error" ? "bg-red-500/70" : "bg-emerald-500",
          ].join(" ")}
          style={{ width: `${item.pct}%` }}
        />
      </div>
      {item.status === "error" && item.error && (
        <p className="truncate font-mono text-[9.5px] text-red-400" title={item.error}>
          {item.error}
        </p>
      )}
    </div>
  );
}

function PickerButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[10.5px] font-medium text-zinc-300 transition-colors hover:border-emerald-600 hover:text-emerald-300 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {label}
    </button>
  );
}

/** Parse a filename's sequence stem the same way the backend does so we
 *  can route uploads into existing sequences. Returns null when the name
 *  doesn't look like `<stem>.<digits>.<ext>` / `<stem>_<digits>.<ext>`.
 *  The regex matches detect_sequence in carve/storage/local.py. */
function detectSequenceStem(filename: string): string | null {
  const m = /^(.+?)[._-]?(\d+)\.[A-Za-z0-9]+$/.exec(filename);
  if (!m) return null;
  const seq = m[1].replace(/[._-]+$/, "");
  return seq || null;
}

/** Client-side integrity check on a dropped image set. Returns `{issue}`
 *  with a human-readable warning if something looks off, else `{issue: null}`.
 *
 *  Heuristics (deliberately conservative so we don't false-alarm on stills):
 *   • If all names match `<stem>.<digits>.<ext>` AND share one stem+ext, we
 *     have a candidate sequence. Validate that the numeric run is contiguous.
 *   • If only SOME match the pattern, that's a mixed drop — warn the user.
 *   • If none match, treat as stills and don't warn. */
function sequenceIntegrity(files: File[]): { issue: string | null } {
  const re = /^(.*)\.(\d+)\.([A-Za-z0-9]+)$/;
  const parsed = files.map((f) => {
    const m = re.exec(f.name);
    return m ? { stem: m[1], frame: parseInt(m[2], 10), ext: m[3].toLowerCase() } : null;
  });
  const matched = parsed.filter((p): p is NonNullable<typeof p> => p !== null);
  if (matched.length === 0) return { issue: null }; // stills, fine
  if (matched.length < files.length) {
    return {
      issue: `${files.length - matched.length} of ${files.length} files don't match the <name>.NNNN.<ext> sequence pattern.`,
    };
  }
  const stems = new Set(matched.map((m) => `${m.stem}.${m.ext}`));
  if (stems.size > 1) {
    return {
      issue: `Mixed sequence stems (${stems.size} different): ${[...stems].slice(0, 3).join(", ")}…`,
    };
  }
  const frames = matched.map((m) => m.frame).sort((a, b) => a - b);
  // Look for gaps. We don't fail on non-1-start (some sequences begin at
  // 1001 or 0100); we only flag missing numbers in the middle of the run.
  const missing: number[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    const gap = frames[i] - frames[i - 1];
    if (gap > 1) {
      for (let g = 1; g < gap && missing.length < 5; g += 1) {
        missing.push(frames[i - 1] + g);
      }
    }
  }
  if (missing.length > 0) {
    return {
      issue: `Sequence has gaps near frame ${missing[0]}${missing.length > 1 ? ` (+${missing.length - 1} more)` : ""}.`,
    };
  }
  return { issue: null };
}

function Empty({ label }: { label: string }) {
  return (
    <p className="rounded border border-dashed border-zinc-800 px-2 py-1.5 text-[10.5px] leading-snug text-zinc-500">
      {label}
    </p>
  );
}

function SequenceRow({
  seq,
  selected,
  onSelect,
  onChanged,
  projectFps,
  projectId,
}: {
  seq: SequenceMeta;
  selected: boolean;
  onSelect: () => void;
  onChanged: () => void;
  projectFps: number;
  projectId: string;
}) {
  const [deleting, setDeleting] = useState(false);
  const [appending, setAppending] = useState(false);
  const appendInputRef = useRef<HTMLInputElement>(null);
  const first = seq.plates[0];
  const ext = first.filename.split(".").pop()?.toUpperCase() ?? "?";
  const aspect = formatAspect(first.width, first.height);
  const durationSeconds = seq.n_frames / projectFps;

  const onDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!(await confirmAction({
      title: `Delete sequence "${seq.id}"?`,
      message: `Removes all ${seq.n_frames} frames.`,
      destructive: true,
    }))) return;
    setDeleting(true);
    try {
      await deleteSequence(seq.id, projectId);
      toast.success(`Deleted sequence "${seq.id}"`);
      onChanged();
    } catch (err) {
      toast.error("Delete failed", { description: (err as Error).message });
    } finally {
      setDeleting(false);
    }
  };

  /** Append picked files as new frames at the end of this sequence. The
   *  backend renames each file to `<seq>.NNNN.<ext>` so naming doesn't
   *  matter — drop anything image-shaped. */
  const onAppend = async (files: File[]) => {
    const images = files.filter(
      (f) => f.type.startsWith("image/") || IMAGE_EXT.test(f.name),
    );
    if (images.length === 0) {
      toast.warning("No image files to add");
      return;
    }
    setAppending(true);
    let ok = 0;
    let failed = 0;
    try {
      // Server picks the next free frame number on every call, so serial
      // posts produce a contiguous run. Parallel posts would race.
      for (let i = 0; i < images.length; i += 1) {
        try {
          await uploadPlate(images[i], undefined, projectId, {
            targetSequenceId: seq.id,
          });
          ok += 1;
        } catch (err) {
          failed += 1;
          toast.error(`Append failed: ${images[i].name}`, {
            description: (err as Error).message,
          });
        }
      }
      if (ok > 0) {
        toast.success(
          `Added ${ok} frame${ok > 1 ? "s" : ""} to "${seq.id}"` +
            (failed > 0 ? ` (${failed} failed)` : ""),
        );
        onChanged();
      }
    } finally {
      setAppending(false);
    }
  };

  return (
    <div
      className={`group rounded-md border transition-all ${
        selected
          ? "border-emerald-500/60 bg-emerald-950/30"
          : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-600"
      }`}
    >
      <button
        onClick={onSelect}
        className="flex w-full items-center gap-2 p-2 text-left"
        aria-expanded={selected}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={plateUrl(first.id)}
          alt=""
          crossOrigin="anonymous"
          className="h-10 w-14 shrink-0 rounded border border-zinc-800 object-cover bg-zinc-950"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12px] font-medium text-zinc-100">{seq.id}</p>
          <p className="text-[10.5px] text-zinc-500">
            {seq.n_frames === 1
              ? `1 frame · awaiting more · click + Add frames to extend`
              : `${seq.n_frames} frames · ${seq.first_frame}–${seq.last_frame}`}
          </p>
        </div>
        <span
          aria-hidden
          className={`text-zinc-500 transition-transform ${selected ? "rotate-90 text-emerald-400" : ""}`}
        >
          ▸
        </span>
      </button>

      {/* Expanded body — metadata + actions. Hidden when collapsed to keep
          the rail scannable for projects with many sequences. */}
      {selected && (
        <div className="border-t border-zinc-800 px-2 py-2">
          <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10.5px]">
            <Meta k="Resolution" v={`${first.width}×${first.height}`} />
            <Meta k="Format" v={ext} />
            <Meta k="Aspect" v={aspect} />
            <Meta k="Frame rate" v={`${projectFps} fps`} />
            <Meta k="Duration" v={`${durationSeconds.toFixed(2)} s`} />
          </dl>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              onClick={(e) => {
                e.stopPropagation();
                appendInputRef.current?.click();
              }}
              disabled={appending}
              aria-label={`add frames to ${seq.id}`}
              title="Append new frames — auto-numbered to extend this sequence"
              className="flex-1 rounded-md border border-emerald-700/40 bg-emerald-950/20 px-2 py-1 text-[10.5px] font-medium text-emerald-300 transition-colors hover:border-emerald-500 hover:bg-emerald-900/30 disabled:opacity-50"
            >
              {appending ? "Adding…" : "+ Add frames"}
            </button>
            <button
              onClick={onDelete}
              disabled={deleting}
              aria-label={`delete sequence ${seq.id}`}
              className="flex-1 rounded-md border border-red-900/60 bg-red-950/30 px-2 py-1 text-[10.5px] font-medium text-red-300 transition-colors hover:border-red-500 hover:bg-red-900/40 disabled:opacity-50"
            >
              {deleting ? "Deleting…" : "Delete"}
            </button>
          </div>
          <input
            ref={appendInputRef}
            type="file"
            accept="image/*,.exr"
            multiple
            hidden
            onChange={async (e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              await onAppend(files);
            }}
          />
        </div>
      )}
    </div>
  );
}

function Meta({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt className="text-zinc-500">{k}</dt>
      <dd className="text-right font-mono text-zinc-300">{v}</dd>
    </>
  );
}

/** Reduce to a clean ratio like 16:9 or 1.85:1 for non-integer cases. */
function formatAspect(w: number, h: number): string {
  if (w <= 0 || h <= 0) return "—";
  const r = w / h;
  const common: [number, string][] = [
    [16 / 9, "16:9"], [9 / 16, "9:16"],
    [4 / 3, "4:3"], [3 / 4, "3:4"],
    [21 / 9, "21:9"], [2.39, "2.39:1"], [1.85, "1.85:1"], [1, "1:1"],
  ];
  for (const [target, label] of common) {
    if (Math.abs(r - target) / target < 0.01) return label;
  }
  return `${r.toFixed(2)}:1`;
}
