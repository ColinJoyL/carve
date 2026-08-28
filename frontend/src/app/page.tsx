import Link from "next/link";

import UploadDropzone from "@/components/UploadDropzone";
import UploadVideoDropzone from "@/components/UploadVideoDropzone";

export default function Home() {
  return (
    <main className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-6 py-16">
      {/* Ambient grid */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage:
            "linear-gradient(to right, white 1px, transparent 1px), linear-gradient(to bottom, white 1px, transparent 1px)",
          backgroundSize: "32px 32px",
        }}
      />
      {/* Soft emerald spotlight */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/3 h-[600px] w-[600px] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-[0.12] blur-3xl"
        style={{ background: "radial-gradient(circle, #10b981 0%, transparent 60%)" }}
      />

      <div className="relative z-10 mb-10 flex flex-col items-center text-center">
        <div className="mb-4 flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/60 px-3 py-1 text-[11px] uppercase tracking-[0.18em] text-zinc-400 backdrop-blur">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
          ML segmentation · matting · for VFX
        </div>
        <h1 className="text-5xl font-semibold tracking-tight text-zinc-50">
          Carve
        </h1>
        <p className="mt-3 max-w-md text-[13px] leading-relaxed text-zinc-400">
          SAM2 multi-ID segmentation, prompted masks, and ViTMatte hero edges — all in your
          browser. Drop a plate (image) or a clip (video) to start.
        </p>
      </div>

      <div className="relative z-10 grid w-full max-w-4xl grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-emerald-300/80">
            Image · plate
          </p>
          <UploadDropzone />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-amber-300/80">
            Video · clean plate
          </p>
          <UploadVideoDropzone />
        </div>
      </div>

      <div className="relative z-10 mt-5 flex flex-col items-center gap-1 text-[12px] text-zinc-500">
        <span>
          Already have plates?{" "}
          <Link
            href="/projects"
            className="font-medium text-emerald-300 underline-offset-4 transition-colors hover:text-emerald-200 hover:underline"
          >
            Open projects →
          </Link>
        </span>
        <span className="text-[10.5px] text-zinc-600">
          (legacy /plates and /sequences still work and route into the Default project)
        </span>
      </div>

      {/* Discoverability for the cheat sheet — without this, V/P/S/M and the
          rest are invisible to a first-time user. */}
      <div className="relative z-10 mt-3 text-[11px] text-zinc-600">
        Press{" "}
        <kbd className="rounded border border-zinc-800 bg-zinc-900 px-1 py-0.5 font-mono text-[10px] text-zinc-300">
          ?
        </kbd>{" "}
        anywhere for keyboard shortcuts.
      </div>

      <div className="relative z-10 mt-10 flex items-center gap-6 text-[11px] text-zinc-500">
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-1 w-1 rounded-full bg-zinc-600" />
          Auto multi-ID
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-1 w-1 rounded-full bg-zinc-600" />
          Prompted SAM
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-1 w-1 rounded-full bg-zinc-600" />
          ViTMatte alpha
        </span>
      </div>
    </main>
  );
}
