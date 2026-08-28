"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  createProject,
  deleteProject,
  listProjects,
  type ProjectMeta,
} from "@/lib/api";
import { confirmAction } from "@/lib/confirm";

/**
 * Projects index — landing page for the workspace.
 *
 * Layout principles match the project view (stepper-era aesthetic): one
 * accent colour (emerald), restrained typography, content groups instead
 * of a single grid. The Default project floats to the top of its own
 * group; everything else is sorted by most-recently-touched so the artist
 * lands on the shot they were just in.
 */
export default function ProjectsPage() {
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [fps, setFps] = useState(24);

  // One-shot retry on transient failure. The Cloudflare quick-tunnel
  // hosting the API occasionally 502s for ~half a second on a cold-ish
  // first request; without a retry the page is stuck on "Loading…"
  // forever and the user has to hard-reload.
  const load = useCallback(async () => {
    setLoadError(null);
    const tryOnce = () => listProjects();
    try {
      const { projects } = await tryOnce();
      setProjects(projects);
    } catch (err1) {
      await new Promise((r) => setTimeout(r, 800));
      try {
        const { projects } = await tryOnce();
        setProjects(projects);
      } catch (err2) {
        const msg = (err2 as Error).message ?? String(err1);
        setLoadError(msg);
        toast.error("Failed to load projects", { description: msg });
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const { defaultProject, namedProjects } = useMemo(() => {
    if (!projects) return { defaultProject: null, namedProjects: [] };
    const def = projects.find((p) => p.id === "default") ?? null;
    const named = projects
      .filter((p) => p.id !== "default")
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
    return { defaultProject: def, namedProjects: named };
  }, [projects]);

  const onCreate = async () => {
    if (!name.trim()) {
      toast.error("Name is required");
      return;
    }
    setCreating(true);
    try {
      await createProject({
        name: name.trim(),
        description: description.trim() || undefined,
        frame_rate: fps,
      });
      setShowNew(false);
      setName("");
      setDescription("");
      setFps(24);
      await load();
    } catch (e) {
      toast.error("Create failed", { description: (e as Error).message });
    } finally {
      setCreating(false);
    }
  };

  const onDelete = async (p: ProjectMeta) => {
    if (p.id === "default") return;
    if (!(await confirmAction({
      title: `Delete "${p.name}"?`,
      message: `Its ${p.n_plates ?? 0} plate${p.n_plates === 1 ? "" : "s"} will move to Default.`,
      destructive: true,
    }))) return;
    try {
      const res = await deleteProject(p.id);
      toast.success(`Deleted "${p.name}"`, {
        description: res.moved_plates > 0
          ? `${res.moved_plates} plates moved to Default`
          : "Project was empty",
      });
      await load();
    } catch (e) {
      toast.error("Delete failed", { description: (e as Error).message });
    }
  };

  if (projects === null) {
    if (loadError) {
      return (
        <main className="flex flex-1 items-center justify-center">
          <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-red-900/60 bg-red-950/20 px-6 py-8 text-center">
            <h2 className="text-[13px] font-semibold text-red-200">Couldn&apos;t load projects</h2>
            <p className="font-mono text-[11px] text-red-300/80">{loadError}</p>
            <button
              onClick={load}
              className="mt-1 rounded-md border border-red-700/60 bg-red-900/30 px-3 py-1.5 text-[12px] font-semibold text-red-200 hover:border-red-500 hover:bg-red-900/50"
            >
              Retry
            </button>
          </div>
        </main>
      );
    }
    return (
      <main className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">
        Loading projects…
      </main>
    );
  }

  const totalShots = namedProjects.length + (defaultProject ? 1 : 0);

  return (
    <main className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b border-zinc-800 px-6 py-3">
        <nav className="flex items-center gap-2 text-[12px]" aria-label="breadcrumb">
          <Link href="/" className="text-sm font-semibold text-zinc-100 hover:text-emerald-400">
            Carve
          </Link>
          <span className="text-zinc-700">/</span>
          <span className="text-[13px] font-medium text-zinc-100">projects</span>
          <span className="ml-2 font-mono text-[11px] text-zinc-500">{totalShots} total</span>
        </nav>
        <button
          onClick={() => setShowNew((v) => !v)}
          className="rounded-md border border-emerald-700/60 bg-emerald-900/30 px-3 py-1.5 text-[12px] font-semibold text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
        >
          + New project
        </button>
      </header>

      <section className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-5xl px-6 py-6">
          {showNew && (
            <NewProjectForm
              name={name}
              description={description}
              fps={fps}
              creating={creating}
              onName={setName}
              onDescription={setDescription}
              onFps={setFps}
              onCreate={onCreate}
              onCancel={() => setShowNew(false)}
            />
          )}

          {projects.length === 0 ? (
            <EmptyHero onCreate={() => setShowNew(true)} />
          ) : (
            <div className="flex flex-col gap-8">
              {namedProjects.length > 0 && (
                <ProjectGroup
                  title="Your projects"
                  hint="Sorted by most recently touched."
                  projects={namedProjects}
                  onDelete={onDelete}
                />
              )}
              {defaultProject && (
                <ProjectGroup
                  title="Default"
                  hint="Catch-all bucket. Plates uploaded without a project land here."
                  projects={[defaultProject]}
                  onDelete={onDelete}
                />
              )}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

function EmptyHero({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-zinc-800 bg-zinc-950/50 px-6 py-16 text-center">
      <h2 className="text-[20px] font-semibold text-zinc-100">No projects yet</h2>
      <p className="max-w-md text-[12.5px] leading-snug text-zinc-400">
        A project is a workspace for one shot. It holds your sequences, the AI&apos;s
        results, and your matte exports — all keyed to the project&apos;s frame rate.
      </p>
      <button
        onClick={onCreate}
        className="mt-2 rounded-md border border-emerald-700/60 bg-emerald-900/30 px-4 py-2 text-[12.5px] font-semibold text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
      >
        Create your first project →
      </button>
    </div>
  );
}

function ProjectGroup({
  title,
  hint,
  projects,
  onDelete,
}: {
  title: string;
  hint?: string;
  projects: ProjectMeta[];
  onDelete: (p: ProjectMeta) => void;
}) {
  return (
    <section>
      <header className="mb-2 flex items-baseline justify-between">
        <h2 className="text-[11px] uppercase tracking-[0.18em] text-emerald-400/80">{title}</h2>
        {hint && <p className="text-[10.5px] text-zinc-500">{hint}</p>}
      </header>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        {projects.map((p) => (
          <ProjectCard key={p.id} project={p} onDelete={onDelete} />
        ))}
      </div>
    </section>
  );
}

function ProjectCard({
  project: p,
  onDelete,
}: {
  project: ProjectMeta;
  onDelete: (p: ProjectMeta) => void;
}) {
  const updatedAgo = relativeTime(p.updated_at);
  return (
    <Link
      href={`/projects/${encodeURIComponent(p.id)}`}
      className="group relative flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 transition-colors hover:border-emerald-500/60 hover:bg-zinc-900/80"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="truncate text-[14px] font-medium text-zinc-100 group-hover:text-emerald-200">
          {p.name}
        </h3>
        {p.id === "default" && (
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-zinc-400">
            default
          </span>
        )}
      </div>
      {p.description ? (
        <p className="line-clamp-2 text-[11.5px] leading-snug text-zinc-400">{p.description}</p>
      ) : (
        <p className="text-[11.5px] leading-snug text-zinc-600">No description</p>
      )}
      <div className="mt-auto flex items-center justify-between font-mono text-[10.5px] text-zinc-500">
        <span>
          {p.n_sequences ?? 0} seq · {p.n_plates ?? 0} plates
        </span>
        <span>{p.frame_rate} fps</span>
      </div>
      {updatedAgo && (
        <span className="font-mono text-[10px] text-zinc-600">edited {updatedAgo}</span>
      )}
      {p.id !== "default" && (
        <button
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onDelete(p);
          }}
          aria-label={`delete project ${p.name}`}
          title="Delete project"
          className="absolute right-2 top-2 hidden rounded p-1 text-zinc-500 hover:bg-red-950/40 hover:text-red-400 group-hover:block"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path
              d="M2 3h8M5 5v4M7 5v4M3 3l1 7h4l1-7M4.5 3V1.5h3V3"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </Link>
  );
}

function NewProjectForm({
  name,
  description,
  fps,
  creating,
  onName,
  onDescription,
  onFps,
  onCreate,
  onCancel,
}: {
  name: string;
  description: string;
  fps: number;
  creating: boolean;
  onName: (v: string) => void;
  onDescription: (v: string) => void;
  onFps: (v: number) => void;
  onCreate: () => void;
  onCancel: () => void;
}) {
  // Esc closes the form. Without this the only way to dismiss is the X
  // button or clicking Cancel; keyboard users were stuck.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !creating) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [creating, onCancel]);
  return (
    <div
      className="mb-6 rounded-xl border border-zinc-800 bg-zinc-950 p-4 shadow-2xl shadow-black/40"
      role="dialog"
      aria-modal="false"
      aria-labelledby="new-project-title"
    >
      <header className="mb-3 flex items-center justify-between">
        <h2 id="new-project-title" className="text-[13px] font-medium text-zinc-100">New project</h2>
        <button
          onClick={onCancel}
          aria-label="Close"
          className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
        >
          <span aria-hidden="true">✕</span>
        </button>
      </header>
      <div className="flex flex-col gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] uppercase tracking-[0.16em] text-zinc-500">Name</span>
          <input
            type="text"
            value={name}
            onChange={(e) => onName(e.target.value)}
            placeholder="Brand X — Q4 spot"
            autoFocus
            className="rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] uppercase tracking-[0.16em] text-zinc-500">
            Description <span className="text-zinc-600">— optional</span>
          </span>
          <input
            type="text"
            value={description}
            onChange={(e) => onDescription(e.target.value)}
            placeholder="One-liner for the shot"
            className="rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12.5px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10.5px] uppercase tracking-[0.16em] text-zinc-500">Frame rate</span>
          <div className="flex items-center gap-2">
            <input
              type="number"
              step="0.001"
              value={fps}
              onChange={(e) => onFps(Number(e.target.value) || 24)}
              className="w-28 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-[12.5px] text-zinc-100 focus:border-emerald-600 focus:outline-none"
            />
            <span className="font-mono text-[10.5px] text-zinc-500">
              fps · 23.976 / 24 / 25 / 29.97 typical
            </span>
          </div>
          <p className="mt-1 rounded border border-zinc-800/60 bg-zinc-900/50 px-2 py-1.5 text-[10.5px] leading-snug text-zinc-500">
            Used at <span className="text-zinc-300">video upload</span> (frame extraction rate) and{" "}
            <span className="text-zinc-300">player playback</span>. Numbered image sequences keep
            their original frame numbers regardless.
          </p>
        </label>
        <div className="mt-2 flex items-center justify-end gap-2">
          <button
            onClick={onCancel}
            className="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-[12px] text-zinc-300 hover:border-zinc-600"
          >
            Cancel
          </button>
          <button
            onClick={onCreate}
            disabled={creating}
            className="rounded-md border border-emerald-700/60 bg-emerald-900/30 px-3 py-1.5 text-[12px] font-semibold text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-900 disabled:text-zinc-500"
          >
            {creating ? "Creating…" : "Create project"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Render an ISO timestamp / unix seconds as "3 hours ago" / "2 days ago".
 *  Falls back to absolute date >7 days out. */
function relativeTime(t: number | string | null | undefined): string | null {
  if (t == null) return null;
  const ts = typeof t === "string" ? Date.parse(t) : t * 1000;
  if (!Number.isFinite(ts)) return null;
  const diff = Date.now() - ts;
  if (diff < 0) return null;
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}
