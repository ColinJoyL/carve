"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  createCleanPlateJob,
  createPropagateJob,
  createSearchJob,
  getJob,
  jobFileUrl,
  plateUrl,
  type CleanPlateResult,
  type JobInfo,
  type PlateMeta,
  type PropagateResult,
  type SearchResult,
} from "@/lib/api";

interface Props {
  plates: PlateMeta[];
  sequenceId: string;
}

type Stage = "idle" | "searching" | "propagating" | "inpainting" | "done" | "failed";

const C = {
  bg: "rgb(10,10,12)",
  bgRaised: "rgb(24,24,27)",
  border: "rgb(39,39,42)",
  borderSubtle: "rgb(63,63,70)",
  text: "rgb(244,244,245)",
  textDim: "rgb(161,161,170)",
  textMuted: "rgb(113,113,122)",
  accent: "rgb(245,158,11)",
  accentHover: "rgb(252,211,77)",
  accentText: "rgb(69,26,3)",
  success: "rgb(52,211,153)",
  successText: "rgb(6,78,59)",
  successBg: "rgba(16,185,129,0.12)",
  danger: "rgb(248,113,113)",
  dangerBg: "rgba(239,68,68,0.10)",
};

/**
 * Full "Auto Remove Subject" panel — proper end-to-end UI:
 *  - Subject text input (SAM 3 search prompt)
 *  - Frame range picker (which frames to process)
 *  - Refinement slider (mask dilation — how aggressive the cut is)
 *  - Big Run button
 *  - Running view: per-stage progress (1/3 Find · 2/3 Track · 3/3 Inpaint)
 *    + percentage + elapsed time + current operation
 *  - Done view: inline preview video + Download MP4 + open-in-tab + Run again
 *  - Failed view: error message + Try again
 *
 * Single-process call chain: this UI → POST /jobs/search → POST /jobs/propagate
 * → POST /jobs/clean_plate. All polled to terminal state with 1.5 s tick.
 */
export default function AutoCleanPlate({ plates, sequenceId }: Props) {
  const router = useRouter();
  const [text, setText] = useState("person");
  const [stage, setStage] = useState<Stage>("idle");
  const [searchJob, setSearchJob] = useState<JobInfo<SearchResult> | null>(null);
  const [propagateJob, setPropagateJob] = useState<JobInfo<PropagateResult> | null>(null);
  const [cleanJob, setCleanJob] = useState<JobInfo<CleanPlateResult> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rangeStart, setRangeStart] = useState(1);
  const [rangeEnd, setRangeEnd] = useState(plates.length);
  const [maskDilation, setMaskDilation] = useState(8); // edge cleanup px
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    setRangeStart((s) => Math.min(Math.max(1, s), plates.length));
    setRangeEnd((e) => Math.min(Math.max(1, e), plates.length));
  }, [plates.length]);

  const busy = stage === "searching" || stage === "propagating" || stage === "inpainting";

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, [busy]);

  const run = async () => {
    setError(null);
    setStage("searching");
    setSearchJob(null);
    setPropagateJob(null);
    setCleanJob(null);
    setStartedAt(Date.now());

    if (!text.trim()) {
      setError("Type a subject — e.g. 'person', 'man', 'car'.");
      setStage("failed");
      return;
    }
    const sliced = plates.slice(rangeStart - 1, rangeEnd);
    if (sliced.length < 2) {
      setError("Pick a range of at least 2 frames.");
      setStage("failed");
      return;
    }

    try {
      const sj = await createSearchJob({ plate_id: sliced[0].id, text: text.trim() });
      const sFinal = await pollUntilDone(sj.id, setSearchJob);
      if (sFinal.status !== "succeeded" || !sFinal.result) {
        throw new Error(sFinal.error ?? "Search failed");
      }
      const instances = sFinal.result.instances ?? [];
      if (instances.length === 0) {
        throw new Error(`Couldn't find "${text.trim()}" in frame ${rangeStart}.`);
      }
      const maskB64 = await fetchAsBase64Png(jobFileUrl(sj.id, instances[0].file));

      setStage("propagating");
      const pj = await createPropagateJob({
        plate_ids: sliced.map((p) => p.id),
        keyframes: [{ frame_index: 0, mask_png_b64: maskB64 }],
      });
      const pFinal = await pollUntilDone(pj.id, setPropagateJob);
      if (pFinal.status !== "succeeded") {
        throw new Error(pFinal.error ?? "Tracking failed");
      }

      setStage("inpainting");
      const cj = await createCleanPlateJob({
        plate_ids: sliced.map((p) => p.id),
        mask_job_id: pj.id,
        mask_dilation: maskDilation,
        fp16: true,
        // Cap working resolution at 1280 px longer side. ProPainter's
        // sparse-transformer attention is O(H/window × W/window × T)², so
        // at full 4K + 300 frames the H100 OOMs even with 90 GB free. 1280
        // is enough for visually-identical clean plates after upscale.
        max_size: 1280,
      });
      const cFinal = await pollUntilDone(cj.id, setCleanJob);
      if (cFinal.status !== "succeeded") {
        throw new Error(cFinal.error ?? "Inpainting failed");
      }

      setStage("done");
      toast.success(`Removed "${text}" from ${sliced.length} frames`);
      // Navigate to the dedicated full-screen result viewer.
      router.push(`/erase/${encodeURIComponent(sequenceId)}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      setStage("failed");
      toast.error("Failed", { description: msg });
    }
  };

  const reset = () => {
    setStage("idle");
    setError(null);
    setStartedAt(null);
    setSearchJob(null);
    setPropagateJob(null);
    setCleanJob(null);
  };

  const triggerDownload = async () => {
    if (!cleanJob?.result) return;
    try {
      const url = jobFileUrl(cleanJob.id, cleanJob.result.preview);
      const filename = `clean_plate_${cleanJob.id.slice(0, 8)}.mp4`;
      const res = await fetch(url, { mode: "cors" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      toast.success(`Downloading ${filename}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast.error("Download failed", { description: msg });
    }
  };

  const combinedPct = (() => {
    if (stage === "done") return 100;
    if (stage === "failed") return 0;
    if (stage === "searching") return Math.round((searchJob?.progress ?? 0) * 8);
    if (stage === "propagating") return 8 + Math.round((propagateJob?.progress ?? 0) * 40);
    if (stage === "inpainting") return 48 + Math.round((cleanJob?.progress ?? 0) * 52);
    return 0;
  })();

  const stepIdx = stage === "searching" ? 0 : stage === "propagating" ? 1 : stage === "inpainting" ? 2 : -1;
  const elapsedS = startedAt ? Math.round((nowMs - startedAt) / 1000) : 0;
  const fmtTime = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

  const stageDetail = (() => {
    if (stage === "searching") return searchJob?.progress_stage ?? "looking for subject…";
    if (stage === "propagating") return propagateJob?.progress_stage ?? "tracking across frames…";
    if (stage === "inpainting") return cleanJob?.progress_stage ?? "inpainting background…";
    return "";
  })();

  return (
    <div
      style={{
        flexShrink: 0,
        background: C.bg,
        borderBottom: `1px solid ${C.border}`,
        position: "relative",
      }}
    >
      {/* Left accent bar */}
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          width: 3,
          background:
            stage === "done" ? C.success : stage === "failed" ? C.danger : C.accent,
        }}
      />
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 10,
          padding: "12px 18px 12px 22px",
        }}
      >
        {/* Row 1: title + status pill + right-side primary action */}
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.text, letterSpacing: "0.02em" }}>
            Auto Remove Subject
          </span>
          {stage === "idle" && (
            <span style={{ fontSize: 11, color: C.textMuted }}>
              Type the subject, pick a frame range, refine the edge, click Run.
            </span>
          )}
          {busy && (
            <StatusPill
              color={C.accent}
              bg="rgba(245,158,11,0.10)"
              label={`Working · ${fmtTime(elapsedS)}`}
            />
          )}
          {stage === "done" && cleanJob?.result && (
            <StatusPill
              color={C.success}
              bg={C.successBg}
              label={`Done · ${cleanJob.result.n_frames} frames · ${fmtTime(elapsedS)}`}
            />
          )}
          {stage === "failed" && (
            <StatusPill color={C.danger} bg={C.dangerBg} label="Failed" />
          )}
          <div style={{ flex: 1 }} />
          {stage === "done" && cleanJob?.result && (
            <>
              <button
                onClick={triggerDownload}
                style={primaryButton(false, C.success, C.successText)}
              >
                <DownloadIcon /> Download MP4
              </button>
              <a
                href={jobFileUrl(cleanJob.id, cleanJob.result.preview)}
                target="_blank"
                rel="noopener noreferrer"
                style={ghostButton()}
              >
                Open in tab
              </a>
              <button onClick={reset} style={ghostButton()}>
                Run again
              </button>
            </>
          )}
          {stage === "failed" && (
            <button onClick={reset} style={primaryButton(false, C.accent, C.accentText)}>
              Try again
            </button>
          )}
        </div>

        {/* Row 2: controls (idle / busy share the same control row, but
            disabled while busy) */}
        {stage !== "done" && (
          <>
            {/* Row 2a — Subject + GENERATE button (always paired so the
                action is impossible to miss, even on narrow viewports). */}
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <FieldLabel label="Subject">
                <input
                  type="text"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="person, boy, car…"
                  disabled={busy}
                  style={inputStyle({ width: 280 })}
                />
              </FieldLabel>
              <button
                onClick={run}
                disabled={busy}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 36,
                  padding: "0 22px",
                  borderRadius: 6,
                  border: "none",
                  background: busy
                    ? "linear-gradient(180deg, rgb(63,63,70), rgb(39,39,42))"
                    : "linear-gradient(180deg, rgb(252,211,77), rgb(245,158,11))",
                  color: busy ? C.textMuted : C.accentText,
                  fontSize: 13,
                  fontWeight: 800,
                  letterSpacing: "0.02em",
                  cursor: busy ? "not-allowed" : "pointer",
                  boxShadow: busy ? "none" : "0 4px 14px -4px rgba(245,158,11,0.5)",
                  whiteSpace: "nowrap",
                }}
              >
                {busy
                  ? "⏳ Generating…"
                  : `▶ Generate · Remove from ${rangeEnd - rangeStart + 1} frames`}
              </button>
            </div>

            {/* Row 2b — secondary settings (frames + edge refine). Below the
                action so the primary CTA is always one glance away. */}
            <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
              <FieldLabel label="Frames">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    border: `1px solid ${C.borderSubtle}`,
                    borderRadius: 6,
                    background: C.bgRaised,
                    padding: "0 10px",
                    height: 30,
                  }}
                >
                  <input
                    type="number"
                    value={rangeStart}
                    min={1}
                    max={plates.length}
                    onChange={(e) =>
                      setRangeStart(clamp(Number(e.target.value) || 1, 1, plates.length))
                    }
                    disabled={busy}
                    style={numberInputStyle()}
                  />
                  <span style={{ color: C.textMuted }}>–</span>
                  <input
                    type="number"
                    value={rangeEnd}
                    min={1}
                    max={plates.length}
                    onChange={(e) =>
                      setRangeEnd(clamp(Number(e.target.value) || plates.length, 1, plates.length))
                    }
                    disabled={busy}
                    style={numberInputStyle()}
                  />
                  <span style={{ fontSize: 11, color: C.textMuted, marginLeft: 4 }}>
                    of {plates.length}
                  </span>
                </div>
              </FieldLabel>
              <FieldLabel label={`Edge refine · ${maskDilation}px`}>
                <input
                  type="range"
                  min={0}
                  max={32}
                  value={maskDilation}
                  onChange={(e) => setMaskDilation(Number(e.target.value))}
                  disabled={busy}
                  title="Higher = wider erase margin. Removes halos but blurs more background."
                  style={{ width: 160, accentColor: C.accent }}
                />
              </FieldLabel>
            </div>
          </>
        )}

        {/* Row 3: PROCESSING PANEL — live progress + animated input
            preview slideshow so the user can see *what's* being worked on
            while the job runs. */}
        {busy && (
          <div
            style={{
              display: "flex",
              gap: 14,
              padding: "12px 14px",
              background: "rgba(245,158,11,0.06)",
              border: `1px solid ${C.accent}`,
              borderRadius: 8,
            }}
          >
            <ProcessingPreview plates={plates} rangeStart={rangeStart} rangeEnd={rangeEnd} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <Step n={1} label="Find subject" active={stepIdx === 0} done={stepIdx > 0} />
                <StepConnector done={stepIdx > 0} />
                <Step n={2} label="Track across frames" active={stepIdx === 1} done={stepIdx > 1} />
                <StepConnector done={stepIdx > 1} />
                <Step n={3} label="Inpaint background" active={stepIdx === 2} done={stepIdx > 2} />
                <div style={{ flex: 1 }} />
                <span
                  style={{
                    fontFamily: "ui-monospace, SFMono-Regular, monospace",
                    fontSize: 12,
                    color: C.text,
                  }}
                >
                  {combinedPct}% · {fmtTime(elapsedS)}
                </span>
              </div>
              <div
                style={{
                  position: "relative",
                  height: 8,
                  borderRadius: 999,
                  background: C.border,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    background: "linear-gradient(90deg, rgb(252,211,77), rgb(245,158,11))",
                    width: `${combinedPct}%`,
                    transition: "width 200ms ease",
                  }}
                />
              </div>
              <p style={{ margin: 0, fontSize: 12, color: C.text, fontWeight: 500 }}>
                ⏳ {stageDetail}
              </p>
              <p style={{ margin: 0, fontSize: 11, color: C.textDim }}>
                Running {rangeEnd - rangeStart + 1} frames · removing “{text}” · don't
                close this page until you see the result.
              </p>
            </div>
          </div>
        )}

        {/* Row: done preview (inline) */}
        {stage === "done" && cleanJob?.result && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 14,
              padding: "10px 12px",
              background: C.successBg,
              border: `1px solid ${C.success}`,
              borderRadius: 6,
            }}
          >
            <video
              ref={videoRef}
              src={jobFileUrl(cleanJob.id, cleanJob.result.preview)}
              autoPlay
              loop
              muted
              playsInline
              style={{
                height: 88,
                width: 156,
                borderRadius: 4,
                background: "black",
                objectFit: "cover",
                border: `1px solid ${C.border}`,
              }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{ margin: 0, fontSize: 12.5, fontWeight: 600, color: C.text }}>
                Preview of clean-plate output
              </p>
              <p style={{ margin: "4px 0 0", fontSize: 11.5, color: C.textDim }}>
                Subject removed across {cleanJob.result.n_frames} frames. ProPainter
                inpainted the background using SAM 2 video tracking. Per-frame PNGs
                are also saved in the job output dir if you need them.
              </p>
            </div>
          </div>
        )}

        {/* Row: failed message */}
        {stage === "failed" && error && (
          <div
            style={{
              padding: "10px 12px",
              background: C.dangerBg,
              border: `1px solid ${C.danger}`,
              borderRadius: 6,
            }}
          >
            <p style={{ margin: 0, fontSize: 12, color: C.text }}>
              <span style={{ color: C.danger, fontWeight: 600 }}>Error · </span>
              {error}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Visual primitives ────────────────────────────────────────────────────

function FieldLabel({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ fontSize: 11, color: C.textDim, whiteSpace: "nowrap" }}>{label}</span>
      {children}
    </div>
  );
}

/** Cycles through the selected range of input frames so the user can see
 *  what's being processed. ~3 fps, looped, with a subtle PROCESSING badge. */
function ProcessingPreview({
  plates,
  rangeStart,
  rangeEnd,
}: {
  plates: PlateMeta[];
  rangeStart: number;
  rangeEnd: number;
}) {
  const [idx, setIdx] = useState(0);
  useEffect(() => {
    const count = Math.max(1, rangeEnd - rangeStart + 1);
    const t = setInterval(() => setIdx((i) => (i + 1) % count), 300);
    return () => clearInterval(t);
  }, [rangeStart, rangeEnd]);
  const plate = plates[Math.min(plates.length - 1, rangeStart - 1 + idx)];
  if (!plate) return null;
  return (
    <div
      style={{
        position: "relative",
        width: 160,
        height: 96,
        borderRadius: 6,
        overflow: "hidden",
        border: `1px solid ${C.borderSubtle}`,
        background: "black",
        flexShrink: 0,
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={plateUrl(plate.id)}
        alt={`Processing frame ${plate.frame_number}`}
        crossOrigin="anonymous"
        style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
      />
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "linear-gradient(180deg, rgba(0,0,0,0) 60%, rgba(0,0,0,0.7) 100%)",
          pointerEvents: "none",
        }}
      />
      <span
        style={{
          position: "absolute",
          top: 6,
          left: 6,
          padding: "2px 6px",
          borderRadius: 4,
          background: "rgba(245,158,11,0.95)",
          color: "rgb(69,26,3)",
          fontSize: 9,
          fontWeight: 800,
          letterSpacing: "0.12em",
          textTransform: "uppercase",
        }}
      >
        ● Processing
      </span>
      <span
        style={{
          position: "absolute",
          bottom: 6,
          left: 6,
          padding: "2px 6px",
          borderRadius: 4,
          background: "rgba(0,0,0,0.6)",
          color: "white",
          fontSize: 10,
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
        }}
      >
        frame {plate.frame_number}
      </span>
    </div>
  );
}

function StatusPill({
  color,
  bg,
  label,
}: {
  color: string;
  bg: string;
  label: string;
}) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 10px",
        borderRadius: 999,
        background: bg,
        color,
        fontSize: 11,
        fontWeight: 600,
        border: `1px solid ${color}`,
      }}
    >
      <span
        style={{
          display: "inline-block",
          width: 6,
          height: 6,
          borderRadius: 999,
          background: color,
        }}
      />
      {label}
    </span>
  );
}

function Step({
  n,
  label,
  active,
  done,
}: {
  n: number;
  label: string;
  active: boolean;
  done: boolean;
}) {
  const color = done ? C.success : active ? C.accent : C.borderSubtle;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 18,
          height: 18,
          borderRadius: 999,
          background: done ? C.success : "transparent",
          border: `1.5px solid ${color}`,
          color: done ? C.bg : color,
          fontSize: 10,
          fontWeight: 700,
        }}
      >
        {done ? "✓" : n}
      </span>
      <span
        style={{
          fontSize: 11.5,
          color: active ? C.text : done ? C.textDim : C.textMuted,
          fontWeight: active ? 600 : 500,
        }}
      >
        {label}
      </span>
    </div>
  );
}

function StepConnector({ done }: { done: boolean }) {
  return (
    <span
      style={{
        flex: "0 1 30px",
        height: 1,
        background: done ? C.success : C.border,
      }}
    />
  );
}

function DownloadIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden style={{ marginRight: 4 }}>
      <path
        d="M12 4v12m0 0l-4-4m4 4l4-4M5 20h14"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function inputStyle(extra: React.CSSProperties = {}): React.CSSProperties {
  return {
    height: 30,
    borderRadius: 6,
    border: `1px solid ${C.borderSubtle}`,
    background: C.bgRaised,
    color: C.text,
    padding: "0 10px",
    fontSize: 13,
    outline: "none",
    ...extra,
  };
}

function numberInputStyle(): React.CSSProperties {
  return {
    width: 44,
    background: "transparent",
    border: "none",
    color: C.text,
    fontSize: 13,
    textAlign: "center",
    fontFamily: "ui-monospace, SFMono-Regular, monospace",
    outline: "none",
  };
}

function primaryButton(
  disabled: boolean,
  bg: string,
  fg: string,
): React.CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    height: 32,
    padding: "0 16px",
    borderRadius: 6,
    border: "none",
    background: disabled ? C.border : bg,
    color: disabled ? C.textMuted : fg,
    fontSize: 12.5,
    fontWeight: 700,
    cursor: disabled ? "not-allowed" : "pointer",
    whiteSpace: "nowrap",
    textDecoration: "none",
  };
}

function ghostButton(): React.CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    height: 32,
    padding: "0 12px",
    borderRadius: 6,
    border: `1px solid ${C.borderSubtle}`,
    background: "transparent",
    color: C.textDim,
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
    textDecoration: "none",
    whiteSpace: "nowrap",
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

async function pollUntilDone<T>(
  jobId: string,
  setter: (j: JobInfo<T>) => void,
): Promise<JobInfo<T>> {
  let consecutiveErrors = 0;
  while (true) {
    try {
      const j = await getJob<T>(jobId);
      consecutiveErrors = 0;
      setter(j);
      if (j.status === "succeeded" || j.status === "failed") return j;
    } catch {
      consecutiveErrors++;
      if (consecutiveErrors >= 8) throw new Error("Lost connection to backend");
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function fetchAsBase64Png(url: string): Promise<string> {
  const res = await fetch(url, { cache: "reload" });
  if (!res.ok) throw new Error(`mask fetch returned ${res.status}`);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
