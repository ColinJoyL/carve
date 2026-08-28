"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  getJob,
  jobFileUrl,
  listPlateJobsBulk,
  listSequences,
  type CleanPlateResult,
  type JobInfo,
} from "@/lib/api";

interface PageProps {
  params: Promise<{ sequenceId: string }>;
}

/**
 * Full-screen result viewer for a clean-plate job. URL: /erase/[sequenceId].
 *
 *  1. On mount, find the latest succeeded clean_plate job for this sequence.
 *  2. Render the result MP4 full-screen (autoplay, loop).
 *  3. Bottom action bar: status text + Try again + Download MP4.
 *  4. Download uses fetch → blob → object URL to dodge cross-origin <a download>
 *     restrictions that bite us in production.
 *
 * If no clean_plate job exists for the sequence, redirect back to the
 * sequence page so the user can kick one off.
 */
export default function ErasePage({ params }: PageProps) {
  const { sequenceId } = use(params);
  const decodedId = decodeURIComponent(sequenceId);
  const router = useRouter();
  const [cleanJob, setCleanJob] = useState<JobInfo<CleanPlateResult> | null>(null);
  const [searchText, setSearchText] = useState<string>("subject");
  const [elapsedS, setElapsedS] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Find the latest clean_plate job that belongs to this sequence.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { sequences } = await listSequences();
        const seq = sequences.find((s) => s.id === decodedId);
        if (!seq) {
          if (!cancelled) {
            setNotFound(true);
            setLoading(false);
          }
          return;
        }
        // Walk every plate's jobs, find the newest clean_plate.
        const { results } = await listPlateJobsBulk(seq.plates.map((p) => p.id));
        let best: JobInfo<CleanPlateResult> | null = null;
        let bestFinished = -Infinity;
        for (const byKind of Object.values(results)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const j = (byKind as any).clean_plate;
          if (!j || j.finished_at == null) continue;
          if (j.finished_at > bestFinished) {
            bestFinished = j.finished_at;
            best = j as JobInfo<CleanPlateResult>;
          }
        }
        if (!best) {
          if (!cancelled) {
            setNotFound(true);
            setLoading(false);
          }
          return;
        }
        // Refetch full job so we get latest params + result + finished_at.
        const full = await getJob<CleanPlateResult>(best.id);
        if (cancelled) return;
        setCleanJob(full);
        if (full.started_at && full.finished_at) {
          setElapsedS(Math.max(0, Math.round(full.finished_at - full.started_at)));
        }
        // Try to recover the search text used (if user ran via Auto bar).
        // We stored it in the search job upstream of propagate. Best effort.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const params = (full.params as any) || {};
        if (typeof params.text === "string") setSearchText(params.text);
        setLoading(false);
      } catch (e) {
        if (cancelled) return;
        setNotFound(true);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [decodedId]);

  const fmtTime = (s: number) =>
    s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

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

  // Loading screen.
  if (loading) {
    return (
      <main
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "rgb(113,113,122)",
          fontSize: 13,
          background: "rgb(10,10,12)",
        }}
      >
        Loading result…
      </main>
    );
  }

  // No result yet → bounce to sequence page.
  if (notFound || !cleanJob?.result) {
    return (
      <main
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          color: "rgb(228,228,231)",
          background: "rgb(10,10,12)",
          padding: 24,
          textAlign: "center",
        }}
      >
        <p style={{ margin: 0, fontSize: 14 }}>
          No clean-plate result yet for this sequence.
        </p>
        <Link
          href={`/sequences/${encodeURIComponent(decodedId)}`}
          style={{
            padding: "10px 18px",
            borderRadius: 6,
            background: "rgb(245,158,11)",
            color: "rgb(69,26,3)",
            fontSize: 13,
            fontWeight: 700,
            textDecoration: "none",
          }}
        >
          Open sequence → Run Auto Remove
        </Link>
      </main>
    );
  }

  const url = jobFileUrl(cleanJob.id, cleanJob.result.preview);

  return (
    <main
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        background: "rgb(10,10,12)",
        position: "relative",
        minHeight: 0,
      }}
    >
      {/* Slim header */}
      <header
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "12px 18px",
          borderBottom: "1px solid rgb(39,39,42)",
          background: "rgb(10,10,12)",
        }}
      >
        <Link
          href={`/sequences/${encodeURIComponent(decodedId)}`}
          style={{
            position: "absolute",
            left: 18,
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            color: "rgb(228,228,231)",
            fontSize: 13,
            fontWeight: 500,
            textDecoration: "none",
          }}
        >
          ◂ Carve
        </Link>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: "0.4em",
            color: "rgb(161,161,170)",
            textTransform: "uppercase",
          }}
        >
          Done
        </span>
      </header>

      {/* Full-bleed video */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "rgb(0,0,0)",
        }}
      >
        <video
          ref={videoRef}
          src={url}
          autoPlay
          loop
          muted
          playsInline
          controls={false}
          style={{
            maxWidth: "100%",
            maxHeight: "100%",
            borderRadius: 4,
            boxShadow: "0 12px 48px -16px rgba(0,0,0,0.8)",
          }}
        />
      </div>

      {/* Green divider line (visual closure between video + actions) */}
      <div
        style={{
          height: 3,
          background: "linear-gradient(90deg, rgb(52,211,153), rgb(16,185,129))",
        }}
      />

      {/* Action bar */}
      <footer
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          padding: "16px 24px",
          background: "rgb(10,10,12)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: "rgb(52,211,153)",
              fontWeight: 700,
              fontSize: 13,
              letterSpacing: "0.18em",
              textTransform: "uppercase",
            }}
          >
            ✓ Done
          </span>
        </div>
        <p
          style={{
            margin: 0,
            color: "rgb(228,228,231)",
            fontSize: 13,
          }}
        >
          Erased <strong style={{ color: "white" }}>“{searchText}”</strong> from{" "}
          <strong style={{ color: "white" }}>{cleanJob.result.n_frames} frames</strong>
          {elapsedS > 0 && (
            <>
              {" "}
              in <strong style={{ color: "white" }}>{fmtTime(elapsedS)}</strong>.
            </>
          )}
        </p>
        <div style={{ flex: 1 }} />
        <button
          onClick={() => router.push(`/sequences/${encodeURIComponent(decodedId)}`)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            height: 36,
            padding: "0 16px",
            borderRadius: 999,
            border: "1px solid rgb(63,63,70)",
            background: "transparent",
            color: "rgb(228,228,231)",
            fontSize: 13,
            fontWeight: 500,
            cursor: "pointer",
          }}
        >
          ↻ Try again
        </button>
        <button
          onClick={triggerDownload}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            height: 38,
            padding: "0 22px",
            borderRadius: 999,
            border: "none",
            background: "linear-gradient(180deg, rgb(52,211,153), rgb(16,185,129))",
            color: "rgb(6,78,59)",
            fontSize: 13,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 4px 14px -4px rgba(16,185,129,0.5)",
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 4v12m0 0l-4-4m4 4l4-4M5 20h14"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Download MP4
        </button>
      </footer>
    </main>
  );
}
