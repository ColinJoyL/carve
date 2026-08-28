// Fetch wrapper around the Carve FastAPI backend.

const BASE = process.env.NEXT_PUBLIC_CARVE_API ?? "http://localhost:8787";
const TOKEN = (process.env.NEXT_PUBLIC_CARVE_API_TOKEN ?? "").trim();

export const apiBase = BASE;

/** Authorization header — present only when NEXT_PUBLIC_CARVE_API_TOKEN
 *  is set at build time. The matching server-side CARVE_API_TOKEN flips
 *  on the bearer-required middleware. Both unset → fully open (dev). */
export const authHeaders: Record<string, string> = TOKEN
  ? { Authorization: `Bearer ${TOKEN}` }
  : {};

/** Map a submit endpoint path -> the job_kind used for credit metering.
 *  Returns null for everything that isn't a billable submit. */
function _carveJobKind(url: string): string | null {
  const path = url.split("?")[0];
  if (/\/sequences\/[^/]+\/refine$/.test(path)) return "refine";
  const m = path.match(/\/jobs\/(search|prompt|auto|crowd|propagate|matte|clean_plate)$/);
  if (m) return m[1];
  if (/\/chat$/.test(path)) return "chat";
  return null;
}

/** When embedded as an iframe (e.g. a host app's /labs/carve route), tell the parent a
 *  billable op was submitted so it can meter credits. The parent decides which
 *  (job_kind, engine) pairs cost credits. Never let this throw into submit. */
function _notifyParentJob(input: RequestInfo | URL, init?: RequestInit): void {
  try {
    if (typeof window === "undefined" || window.parent === window) return;
    if ((init?.method ?? "GET").toUpperCase() !== "POST") return;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const kind = _carveJobKind(url);
    if (!kind) return;
    let engine: string | null = null;
    if (typeof init?.body === "string") {
      try {
        engine = (JSON.parse(init.body)?.engine as string) ?? null;
      } catch {
        /* body not JSON */
      }
    }
    window.parent.postMessage({ type: "carve:job", job_kind: kind, engine }, "*");
  } catch {
    /* metering must never break a job submission */
  }
}

/** Wrap fetch so authHeaders get merged into every call without each
 *  endpoint helper having to remember. Same surface as fetch(). On a
 *  successful submit it notifies an embedding parent for credit metering. */
async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let res: Response;
  if (!TOKEN) {
    res = await fetch(input, init);
  } else {
    const headers = new Headers(init?.headers);
    if (!headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${TOKEN}`);
    }
    res = await fetch(input, { ...init, headers });
  }
  if (res.ok) _notifyParentJob(input, init);
  return res;
}

async function unwrap<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // FastAPI returns errors as `{"detail": "..."}` (or a validation array).
    // Surface the human-readable detail when present so toasts show
    // "painted mask is empty — paint a region first" instead of a raw
    // JSON blob. Fall back to the raw body for non-FastAPI errors.
    let message = body.slice(0, 400);
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.detail === "string") {
        message = parsed.detail;
      } else if (Array.isArray(parsed?.detail) && parsed.detail.length > 0) {
        // Validation errors come back as [{loc, msg, type}, ...]
        message = parsed.detail
          .map((d: { msg?: string; loc?: unknown[] }) => d.msg ?? JSON.stringify(d))
          .join("; ");
      }
    } catch {
      /* not JSON; keep the raw body excerpt */
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

// ─── Schemas (mirrors backend Pydantic) ──────────────────────────────────

export interface UploadResponse {
  plate_id: string;
  filename: string;
  size_bytes: number;
  width: number;
  height: number;
  mime: string;
  sequence_id?: string | null;
  frame_number?: number | null;
}

export interface PlateMeta {
  id: string;
  filename: string;
  width: number;
  height: number;
  mime: string;
  size_bytes: number;
  uploaded_at: number;
  sequence_id: string | null;
  frame_number: number | null;
}

export interface SequenceMeta {
  id: string;
  n_frames: number;
  first_frame: number;
  last_frame: number;
  uploaded_at: number;
  plates: PlateMeta[];
}

export async function listPlates(
  projectId?: string,
): Promise<{ plates: PlateMeta[] }> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  return unwrap(await authFetch(`${BASE}/plates${qs}`));
}

export interface PlateJobSummary {
  id: string;
  kind: JobKind | "search";
  status: JobStatus;
  created_at: number;
  finished_at: number | null;
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
}

export async function listPlateJobs(plateId: string): Promise<{ jobs: PlateJobSummary[] }> {
  return unwrap(await authFetch(`${BASE}/plates/${plateId}/jobs`));
}

/** Latest succeeded job per kind, for many plates at once. Backed by the
 *  SQLite index — one round-trip instead of N parallel listPlateJobs calls. */
export interface PlatesJobsBulkResult {
  results: Record<string, Record<string, { id: string; finished_at: number | null }>>;
}
// Chunk size for the bulk-jobs lookup. The backend caps requests defensively
// (5000), but we chunk well under that so a 600-frame video upload doesn't
// have to load all rows into a single response. 400 keeps each round-trip
// cheap and lets the browser parallelise.
const BULK_PLATES_CHUNK = 400;

export async function listPlateJobsBulk(plateIds: string[]): Promise<PlatesJobsBulkResult> {
  if (plateIds.length === 0) return { results: {} };
  if (plateIds.length <= BULK_PLATES_CHUNK) {
    return unwrap(
      await authFetch(`${BASE}/plates/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plate_ids: plateIds }),
      }),
    );
  }
  // Long sequence: chunk and merge. Run chunks in parallel — the backend
  // query is indexed, so this is fast even at 1k+ plates.
  const chunks: string[][] = [];
  for (let i = 0; i < plateIds.length; i += BULK_PLATES_CHUNK) {
    chunks.push(plateIds.slice(i, i + BULK_PLATES_CHUNK));
  }
  const responses = await Promise.all(
    chunks.map(async (c) =>
      unwrap<PlatesJobsBulkResult>(
        await authFetch(`${BASE}/plates/jobs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plate_ids: c }),
        }),
      ),
    ),
  );
  const merged: PlatesJobsBulkResult = { results: {} };
  for (const r of responses) Object.assign(merged.results, r.results);
  return merged;
}

// Short-lived dedup + TTL cache for /sequences. Multiple panels (SequenceApply,
// MatteSequenceApply, plate page) all need the project's sequence list and end
// up triggering it back-to-back on plate navigation. Without dedup we saw 30+
// identical requests in a single session. 800 ms is long enough to coalesce
// the burst on a single plate change and short enough that a freshly-uploaded
// frame still shows up on the next nav.
type SeqResult = { sequences: SequenceMeta[] };
const _sequencesCache = new Map<string, { at: number; promise: Promise<SeqResult> }>();
const SEQUENCES_TTL_MS = 800;

export async function listSequences(
  projectId?: string,
): Promise<SeqResult> {
  const key = projectId ?? "";
  const cached = _sequencesCache.get(key);
  const now = Date.now();
  if (cached && now - cached.at < SEQUENCES_TTL_MS) {
    return cached.promise;
  }
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  const promise = (async () => {
    try {
      return await unwrap<SeqResult>(await authFetch(`${BASE}/sequences${qs}`));
    } catch (err) {
      // On failure, evict so the next call re-fetches instead of returning
      // the stale rejected promise.
      _sequencesCache.delete(key);
      throw err;
    }
  })();
  _sequencesCache.set(key, { at: now, promise });
  return promise;
}

// ─── Projects (v3 organising layer) ──────────────────────────────────────

export interface ProjectMeta {
  id: string;
  name: string;
  description: string | null;
  created_at: number;
  updated_at: number;
  frame_rate: number;
  /** Only present on list_projects(); inline counts so the list page
   *  doesn't have to N+1 fetch each project's contents. */
  n_plates?: number;
  n_sequences?: number;
}

export interface ProjectDetail extends ProjectMeta {
  plates: PlateMeta[];
  sequences: SequenceMeta[];
}

export async function listProjects(): Promise<{ projects: ProjectMeta[] }> {
  return unwrap(await authFetch(`${BASE}/projects`));
}

export async function getProject(projectId: string): Promise<ProjectDetail> {
  return unwrap(await authFetch(`${BASE}/projects/${encodeURIComponent(projectId)}`));
}

export async function createProject(
  payload: { name: string; description?: string; frame_rate?: number },
): Promise<ProjectMeta> {
  return unwrap(
    await authFetch(`${BASE}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

export async function patchProject(
  projectId: string,
  payload: { name?: string; description?: string; frame_rate?: number },
): Promise<ProjectMeta> {
  return unwrap(
    await authFetch(`${BASE}/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

export async function deleteProject(
  projectId: string,
): Promise<{ deleted: string; moved_plates: number }> {
  const r = await authFetch(`${BASE}/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

export async function deletePlate(plateId: string): Promise<void> {
  const r = await authFetch(`${BASE}/plates/${plateId}`, { method: "DELETE" });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
}

export async function deleteSequence(
  sequenceId: string,
  projectId?: string | null,
): Promise<{ deleted: string[] }> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  const r = await authFetch(`${BASE}/sequences/${encodeURIComponent(sequenceId)}${qs}`, {
    method: "DELETE",
  });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

export type BatchKind = "auto" | "search" | "matte_birefnet";

export interface BatchInfo {
  id: string;
  kind: BatchKind;
  plate_ids: string[];
  child_job_ids: string[];
  params: Record<string, unknown>;
  created_at: number;
}

export interface BatchStatus {
  id: string;
  kind: BatchKind;
  total: number;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  children: Array<{ job_id: string; plate_id: string; status: string }>;
}

export async function createBatch(
  plateIds: string[],
  kind: BatchKind,
  params: Record<string, unknown> = {},
): Promise<BatchInfo> {
  return unwrap(
    await authFetch(`${BASE}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plate_ids: plateIds, kind, params }),
    }),
  );
}

export async function getBatchStatus(batchId: string): Promise<BatchStatus> {
  return unwrap(await authFetch(`${BASE}/batch/${batchId}/status`));
}

export async function listBatches(limit = 20): Promise<{ batches: BatchInfo[] }> {
  return unwrap(await authFetch(`${BASE}/batches?limit=${limit}`));
}

export function batchZipUrl(batchId: string): string {
  return `${BASE}/batch/${batchId}/zip`;
}

// ─── Blueprint apply (sequence-level chained replay) ────────────────────

export interface BlueprintStep {
  op: "auto" | "prompt" | "search" | "matte";
  params: Record<string, unknown>;
  source_step?: number | null;
  source_index?: number | null;
}

export interface ApplyInfo {
  id: string;
  sequence_id: string;
  blueprint: BlueprintStep[];
  plate_ids: string[];
  chain_job_ids: string[][];
  created_at: number;
}

export interface ApplyStatus {
  id: string;
  sequence_id: string;
  total: number;
  n_steps: number;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  final_job_ids: string[];
  plates: Array<{ plate_id: string; chain_statuses: string[]; final: string }>;
}

export async function applyBlueprint(
  sequenceId: string,
  blueprint: BlueprintStep[],
  range?: { frame_start?: number | null; frame_end?: number | null },
  projectId?: string | null,
): Promise<ApplyInfo> {
  const body: Record<string, unknown> = { blueprint };
  if (range?.frame_start != null) body.frame_start = range.frame_start;
  if (range?.frame_end != null) body.frame_end = range.frame_end;
  if (projectId) body.project_id = projectId;
  return unwrap(
    await authFetch(`${BASE}/sequences/${encodeURIComponent(sequenceId)}/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

export async function getApplyStatus(applyId: string): Promise<ApplyStatus> {
  return unwrap(await authFetch(`${BASE}/applies/${applyId}/status`));
}

/** Streaming-zip URL for an entire sequence, named with DCC padded-frame
 *  convention (`{seq}.{NNNN}.{ext}`). Pass as an `<a download>` href so the
 *  browser handles the download.
 *
 *  - kind="source" pulls the original uploaded plates (no job needed)
 *  - kind="matte"/"auto"/"search"/"prompt" pulls the latest succeeded
 *    job's primary output per frame
 *  - format="auto" keeps original extensions (only meaningful for source)
 */
export function sequenceExportUrl(
  sequenceId: string,
  kind: "source" | "matte" | "hard_matte" | "auto" | "search" | "prompt" = "matte",
  format: "exr" | "png" | "auto" = "exr",
  pad = 4,
  projectId?: string | null,
): string {
  const qs = new URLSearchParams({ kind, format, pad: String(pad) });
  if (projectId) qs.set("project_id", projectId);
  return `${BASE}/sequences/${encodeURIComponent(sequenceId)}/export?${qs}`;
}

/** Streaming-zip URL for the entire project — every sequence's source
 *  plates + latest succeeded outputs of every kind + a manifest. */
export function projectExportUrl(projectId: string, pad = 4): string {
  const qs = new URLSearchParams({ pad: String(pad) });
  return `${BASE}/projects/${encodeURIComponent(projectId)}/export?${qs}`;
}

/** Animated-spline export — SVG (multi-frame, AE-friendly) or Nuke .nk
 *  Roto-node snippet. Defaults to the tier-2 LK tracker so the exported
 *  outline has temporal correspondence (point i on frame N is the same
 *  physical location on frame N+1). Pass tracker="none" for the original
 *  per-frame independent contour. */
export function sequenceExportSplineUrl(
  sequenceId: string,
  format: "svg" | "nuke" = "svg",
  maxPoints = 64,
  tracker: "lk" | "none" = "lk",
  projectId?: string | null,
): string {
  const qs = new URLSearchParams({
    format,
    max_points: String(maxPoints),
    tracker,
  });
  if (projectId) qs.set("project_id", projectId);
  return `${BASE}/sequences/${encodeURIComponent(sequenceId)}/export_spline?${qs}`;
}

export type JobKind = "auto" | "prompt" | "matte";
export type JobStatus = "pending" | "running" | "succeeded" | "failed";

export interface JobInfo<TResult = Record<string, unknown>> {
  id: string;
  kind: JobKind;
  status: JobStatus;
  params: Record<string, unknown>;
  result: TResult | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  progress?: number;          // 0..1
  progress_stage?: string | null;
  /** 1-indexed position in the GPU queue while pending. 0 = currently
   *  running on the GPU. null when the job isn't queued (already finished
   *  or never used the GPU). */
  queue_position?: number | null;
  /** Snapshot of the total GPU queue depth at the moment this response was
   *  served. Useful to render "#3 of 7 in queue". */
  queue_depth?: number | null;
}

export interface AutoLayer {
  id: number;
  area: number;
  bbox: [number, number, number, number];
  predicted_iou: number;
  stability_score: number;
  file: string;
}

export interface AutoResult {
  n_masks: number;
  overlay: string;
  layers: AutoLayer[];
  exr: string | null;
  manifest: string | null;
}

export interface PromptCandidate {
  index: number;
  score: number;
  file: string;
}

export interface PromptResult {
  candidates: PromptCandidate[];
  best_index: number;
  best: string | null;
}

export interface MatteResult {
  alpha: string;
  alpha_exr: string;
  trimap: string;
  edge_thickness: number;
  source: "trimap_plate" | "derived";
  source_job_id: string | null;
}

export type AutoJob = JobInfo<AutoResult>;
export type PromptJob = JobInfo<PromptResult>;
export type MatteJob = JobInfo<MatteResult>;

// ─── HTTP ────────────────────────────────────────────────────────────────

export async function healthz(): Promise<Record<string, unknown>> {
  return unwrap(await authFetch(`${BASE}/healthz`));
}

export interface VideoUploadResponse {
  sequence_id: string;
  n_frames: number;
  fps: number;
  project_id: string;
  plate_ids: string[];
}

/** Upload a video file; backend uses ffmpeg to extract frames at the
 *  project's FPS (or `fps` override), creates one plate per frame, and
 *  groups them under a single auto-generated sequence id. */
export async function uploadVideo(
  file: File,
  onProgress?: (pct: number, loaded?: number) => void,
  projectId?: string | null,
  fps?: number,
): Promise<VideoUploadResponse> {
  if (!onProgress) {
    const form = new FormData();
    form.append("file", file);
    if (projectId) form.append("project_id", projectId);
    if (fps) form.append("fps", String(fps));
    return unwrap(await authFetch(`${BASE}/upload/video`, { method: "POST", body: form }));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}/upload/video`);
    if (TOKEN) xhr.setRequestHeader("Authorization", `Bearer ${TOKEN}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100), e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch (err) {
          reject(err);
        }
      } else {
        reject(new Error(`${xhr.status} ${xhr.statusText}: ${xhr.responseText.slice(0, 200)}`));
      }
    };
    xhr.onerror = () =>
      reject(
        new Error(
          `Network failure during video upload (${formatBytes(file.size)}). The ` +
          `tunnel may have dropped the connection — try a shorter clip or split ` +
          `the video into segments.`,
        ),
      );
    xhr.ontimeout = () =>
      reject(new Error(`Video upload timed out after ${xhr.timeout}ms.`));
    xhr.onabort = () => reject(new Error("Video upload aborted"));
    const form = new FormData();
    form.append("file", file);
    if (projectId) form.append("project_id", projectId);
    if (fps) form.append("fps", String(fps));
    xhr.send(form);
  });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Upload a video in 5 MB chunks, then finalize. Same response shape as
 *  uploadVideo so callers can swap based on file size.
 *
 *  Why: Cloudflare quick-tunnels (the free trycloudflare.com path) reliably
 *  drop multi-hundred-MB request bodies mid-flight. Splitting client-side
 *  and reassembling server-side bounds each request to ~5 MB and survives
 *  individual chunk failures via retry. */
export async function uploadVideoChunked(
  file: File,
  onProgress?: (pct: number, loaded?: number) => void,
  projectId?: string | null,
  fps?: number,
): Promise<VideoUploadResponse> {
  // 1. init — server allocates a tempfile + returns an upload_id
  const initRes = await authFetch(`${BASE}/upload/video/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: file.name,
      project_id: projectId ?? undefined,
      fps: fps ?? undefined,
    }),
  });
  if (!initRes.ok) {
    const body = await initRes.text().catch(() => "");
    throw new Error(`init: ${initRes.status} ${body.slice(0, 200)}`);
  }
  const init = await initRes.json() as { upload_id: string; chunk_size_recommended: number };
  const uploadId = init.upload_id;
  const chunkSize = Math.max(1024 * 1024, init.chunk_size_recommended || 5 * 1024 * 1024);

  // 2. chunks — POST each 5 MB slice in order. One retry per chunk on
  //    transient network failures (the same tunnel that drops big
  //    uploads sometimes blips during small ones too).
  let uploaded = 0;
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, file.size);
    const slice = file.slice(offset, end);
    const form = new FormData();
    form.append("file", slice, file.name);
    const attempt = async (): Promise<Response> =>
      authFetch(`${BASE}/upload/video/chunk/${encodeURIComponent(uploadId)}`, {
        method: "POST",
        body: form,
      });
    let r: Response;
    try {
      r = await attempt();
    } catch {
      await new Promise((res) => setTimeout(res, 600));
      r = await attempt();
    }
    if (!r.ok) {
      // Best-effort cleanup before bubbling the error.
      await authFetch(`${BASE}/upload/video/chunk/${encodeURIComponent(uploadId)}`, {
        method: "DELETE",
      }).catch(() => undefined);
      const body = await r.text().catch(() => "");
      throw new Error(`chunk ${offset}-${end}: ${r.status} ${body.slice(0, 200)}`);
    }
    uploaded = end;
    if (onProgress) onProgress(Math.round((uploaded / file.size) * 100), uploaded);
  }

  // 3. finalize — server hands the assembled file to ffmpeg + creates
  //    one plate per emitted frame.
  const finalRes = await authFetch(
    `${BASE}/upload/video/finalize/${encodeURIComponent(uploadId)}`,
    { method: "POST" },
  );
  if (!finalRes.ok) {
    const body = await finalRes.text().catch(() => "");
    throw new Error(`finalize: ${finalRes.status} ${body.slice(0, 200)}`);
  }
  return finalRes.json();
}

/** Delete a job — removes the JSON sidecar, the output dir, and the SQL
 *  index row. Refuses to delete pending/running jobs (server returns 409). */
export async function deleteJob(jobId: string): Promise<{ deleted: string }> {
  const r = await authFetch(`${BASE}/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`${r.status} ${r.statusText}: ${body.slice(0, 200)}`);
  }
  return r.json();
}

/** Delete every succeeded job of `kind` for the given plates. One round trip
 *  that walks the index, removes each sidecar / output dir / index row, and
 *  reports which ids were deleted vs skipped (in-flight). Used by the
 *  sequence-row "× all" button so the whole history disappears at once
 *  instead of one-job-per-click via the latest-per-plate listing. */
export async function deletePlateJobsByKind(
  plateIds: string[],
  kind: string,
): Promise<{ deleted: string[]; skipped: string[] }> {
  const r = await authFetch(`${BASE}/plates/jobs/delete-by-kind`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plate_ids: plateIds, kind }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`${r.status} ${r.statusText}: ${body.slice(0, 200)}`);
  }
  return r.json();
}

export interface UploadOptions {
  /** Force the new plate to extend this sequence id instead of letting the
   *  filename decide. The backend renames the file on disk to fit the
   *  sequence's `<stem>.NNNN.<ext>` shape and assigns the next free
   *  frame number unless `targetFrameNumber` overrides it. */
  targetSequenceId?: string | null;
  targetFrameNumber?: number | null;
}

export async function uploadPlate(
  file: File,
  onProgress?: (pct: number, loaded?: number) => void,
  projectId?: string | null,
  options?: UploadOptions,
): Promise<UploadResponse> {
  const form = new FormData();
  form.append("file", file);
  if (projectId) form.append("project_id", projectId);
  if (options?.targetSequenceId) form.append("target_sequence_id", options.targetSequenceId);
  if (options?.targetFrameNumber != null) {
    form.append("target_frame_number", String(options.targetFrameNumber));
  }

  if (!onProgress) {
    return unwrap(await authFetch(`${BASE}/upload`, { method: "POST", body: form }));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}/upload`);
    if (TOKEN) xhr.setRequestHeader("Authorization", `Bearer ${TOKEN}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100), e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch (err) {
          reject(err);
        }
      } else {
        reject(new Error(`${xhr.status} ${xhr.statusText}: ${xhr.responseText.slice(0, 200)}`));
      }
    };
    xhr.onerror = () =>
      reject(
        new Error(
          `Network failure during upload (${formatBytes(file.size)}). The tunnel ` +
          `may have hiccuped — retry in a moment.`,
        ),
      );
    xhr.ontimeout = () =>
      reject(new Error(`Upload timed out after ${xhr.timeout}ms.`));
    xhr.onabort = () => reject(new Error("Upload aborted"));
    xhr.send(form);
  });
}

export function plateUrl(plateId: string): string {
  return `${BASE}/plates/${plateId}`;
}

export function jobFileUrl(jobId: string, filename: string): string {
  return `${BASE}/jobs/${jobId}/files/${filename}`;
}

export async function getJob<T = Record<string, unknown>>(jobId: string): Promise<JobInfo<T>> {
  return unwrap(await authFetch(`${BASE}/jobs/${jobId}`));
}

export interface AutoParams {
  plate_id: string;
  max_masks?: number;
  points_per_side?: number;
  pred_iou_thresh?: number;
  stability_score_thresh?: number;
  min_mask_region_area?: number;
  export_all_exr?: boolean;
}

export async function createAutoJob(p: AutoParams): Promise<AutoJob> {
  return unwrap(
    await authFetch(`${BASE}/jobs/auto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

export interface PromptPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

export interface PromptParams {
  plate_id: string;
  points?: PromptPoint[];
  box?: [number, number, number, number];
  multimask?: boolean;
}

export interface SearchInstance {
  id: number;
  score: number;
  bbox: [number, number, number, number];
  file: string;
}

export interface SearchResult {
  text: string;
  n_instances: number;
  overlay: string;
  instances: SearchInstance[];
  /** Crowd-mode bonus outputs. Present only when the job kind is "crowd"
   *  and there was at least one detection. exr is the per-pixel ObjectID
   *  channel (Nuke standard); export_zip bundles EXR + per-instance PNG
   *  masks + people.json so artists can drop the whole thing into a NLE. */
  exr?: string | null;
  manifest?: string | null;
  export_zip?: string | null;
  /** Crowd-only: total fraction of image covered by union of instances. */
  coverage?: number;
  /** Crowd-only: number of instances added by the OWLv2 recall-boost pass. */
  n_boost_added?: number;
}

export type SearchJob = JobInfo<SearchResult>;

export type SearchEngine = "sam3" | "owlv2_sam2";

export interface SearchParams {
  plate_id: string;
  text: string;
  max_instances?: number;
  score_threshold?: number;
  engine?: SearchEngine;
}

export async function createSearchJob(p: SearchParams): Promise<SearchJob> {
  return unwrap(
    await authFetch(`${BASE}/jobs/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

/** Crowd job: dense per-person segmentation. Same result shape as a search
 *  job (overlay + per-instance file list) so the SearchPanel renders it
 *  through the same instance grid. Defaults match the backend's CrowdJobRequest. */
export interface CrowdParams {
  plate_id: string;
  /** Noun fed to SAM 3 inside each tile. Defaults to "person" on the
   *  backend if omitted. Use "squirrel", "fan", "head", etc. for non-person
   *  dense same-class scenes. Crowd mode is one prompt → every instance. */
  text?: string;
  engine?: SearchEngine;
  max_people?: number;
  tile_size?: number;
  tile_overlap?: number;
  score_threshold?: number;
  mask_dedupe_iou?: number;
  detector_boost?: boolean;
}

export async function createCrowdJob(p: CrowdParams): Promise<SearchJob> {
  return unwrap(
    await authFetch(`${BASE}/jobs/crowd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

export interface QueuedJob extends JobInfo {
  // Same JobInfo shape; alias is just for clarity at call sites.
}

/** GET /jobs/queue — every GPU job currently pending or running, in submit
 *  order. Used by the TopBar queue badge + popover. */
export async function listJobQueue(): Promise<QueuedJob[]> {
  return unwrap(await authFetch(`${BASE}/jobs/queue`));
}

export async function createPromptJob(p: PromptParams): Promise<PromptJob> {
  return unwrap(
    await authFetch(`${BASE}/jobs/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

export type MatteEngine = "pymatting" | "vitmatte" | "birefnet";

/** SAM 2 video propagation — see backend handle_propagate. */
export interface PropagateKeyframe {
  frame_index: number;
  mask_png_b64: string;
}

export type PropagateEngine = "sam2" | "sam3";

export interface PropagateParams {
  plate_ids: string[];
  keyframes: PropagateKeyframe[];
  /** Video tracker. sam2 (default) is faster and matches SAM 3 on clean
   *  single-subject shots; sam3 is the concept-embedding tracker and is
   *  the preferred choice for multi-instance / occlusion-heavy content. */
  engine?: PropagateEngine;
}

export interface PropagateFile {
  plate_id: string;
  frame_index: number;
  file: string;
}

export interface PropagateResult {
  n_frames: number;
  n_keyframes: number;
  files: PropagateFile[];
  pad: number;
}

export async function createPropagateJob(
  p: PropagateParams,
): Promise<JobInfo<PropagateResult>> {
  return unwrap(
    await authFetch(`${BASE}/jobs/propagate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

/** Fan out a per-frame pymatting/vitmatte refinement using a completed
 *  propagate job as the source mask. Returns the same shape as applyBlueprint
 *  so the existing apply status polling works unchanged. */
export async function refineFromPropagate(
  sequenceId: string,
  propagateJobId: string,
  engine: "pymatting" | "vitmatte",
  edgeThickness = 15,
  projectId?: string | null,
  quality?: {
    adaptive_trimap?: boolean;
    refine_alpha?: boolean;
    estimate_foreground?: boolean;
  },
): Promise<ApplyInfo> {
  return unwrap(
    await authFetch(`${BASE}/sequences/${encodeURIComponent(sequenceId)}/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        propagate_job_id: propagateJobId,
        engine,
        edge_thickness: edgeThickness,
        adaptive_trimap: quality?.adaptive_trimap ?? false,
        refine_alpha: quality?.refine_alpha ?? false,
        estimate_foreground: quality?.estimate_foreground ?? false,
        ...(projectId ? { project_id: projectId } : {}),
      }),
    }),
  );
}

/** ProPainter video inpainting — remove the masked subject across a
 *  sequence and fill the hole with a temporally consistent background.
 *  See backend handle_clean_plate. */
export interface CleanPlateParams {
  plate_ids: string[];
  /** A completed propagate or matte_video job id whose per-frame masks
   *  cover the same plate_ids in the same order. */
  mask_job_id: string;
  mask_dilation?: number;
  neighbor_length?: number;
  ref_stride?: number;
  subvideo_length?: number;
  raft_iter?: number;
  /** -1 = native resolution; >0 caps the longer side (multiples of 8). */
  max_size?: number;
  fp16?: boolean;
  preview_fps?: number;
}

export interface CleanPlateFile {
  plate_id: string;
  frame_index: number;
  file: string;
}

export interface CleanPlateResult {
  engine: "propainter";
  n_frames: number;
  mask_job_id: string;
  files: CleanPlateFile[];
  pad: number;
  /** Filename of the convenience preview MP4 inside the job output dir.
   *  Fetch via jobFileUrl(jobId, result.preview). */
  preview: string;
}

export async function createCleanPlateJob(
  p: CleanPlateParams,
): Promise<JobInfo<CleanPlateResult>> {
  return unwrap(
    await authFetch(`${BASE}/jobs/clean_plate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}

export type QCVerdict = "ok" | "warn" | "fail";

export interface QCResult {
  verdict: QCVerdict;
  reason: string;
  sample_plate_id: string;
  sample_job_id: string;
}

/** Ask the backend to score the matte quality of a finished apply with
 *  Gemini Flash. The API key lives only in the server's systemd env; this
 *  call returns a verdict + one-line reason. 503 if the server has no key. */
export async function qcRecipe(applyId: string, intentText: string): Promise<QCResult> {
  return unwrap(
    await authFetch(`${BASE}/qc/recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apply_id: applyId, intent_text: intentText }),
    }),
  );
}

export interface MatteParams {
  plate_id: string;
  engine?: MatteEngine;
  trimap_plate_id?: string;
  derive_from_job_id?: string;
  derive_mask_index?: number;
  /** Base64-encoded PNG of a hand-painted source mask (white = subject, black = bg).
   *  Mutually exclusive with trimap_plate_id and derive_from_job_id. */
  painted_mask_png_b64?: string;
  edge_thickness?: number;
}

export async function createMatteJob(p: MatteParams): Promise<MatteJob> {
  return unwrap(
    await authFetch(`${BASE}/jobs/matte`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(p),
    }),
  );
}
