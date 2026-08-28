# Architecture

A short companion to the README — enough to navigate the codebase and know where to add things.

## Process model

```
                ┌─────────────────────────────────────┐
                │           Vercel (Next.js)          │
                │  / · /plates · /sequences · /p/[id] │
                └──────────────────┬──────────────────┘
                                   │  HTTPS (Cloudflare tunnel)
                                   ▼
                ┌─────────────────────────────────────┐
                │     uvicorn + FastAPI (GPU host)         │
                │  routes/  jobs/  storage/  models/  │
                │  one asyncio.Lock → GPU             │
                └──────────────┬───────────────┬──────┘
                               │               │
                          /data/carve     /data/carve/storage/
                          /weights        ├─ plates/{id}/{file}
                          /hf_cache       ├─ jobs/{id}.json
                                          ├─ outputs/{id}/...
                                          └─ index.db   (SQLite WAL)
```

- **One uvicorn worker.** All GPU work serialises through `JobRunner._gpu_lock`. Multi-worker would need a Redis lock keyed by GPU index.
- **No background workers.** Jobs are `asyncio.Task`s on the API process. An API restart kills in-flight jobs; the user re-runs.
- **State on disk first, index second.** Every job and plate has a JSON sidecar; the SQLite index is rebuildable from disk and treated as a cache.

## Job lifecycle

1. `POST /jobs/auto` (or `prompt` / `search` / `matte` / `propagate`) validates via Pydantic, runs cheap pre-checks (e.g. matte verifies its `derive_from_job_id` parent exists and succeeded), and calls `runner.submit("kind", params)`.
2. The runner creates an `asyncio.Task` that waits on the GPU lock, flips status to `running`, calls the registered handler, then `succeeded` / `failed` with `finished_at`.
3. Status transitions persist *atomically* via tempfile + `os.replace` to the JSON sidecar **and** upsert into the SQLite index.
4. Frontends poll `GET /jobs/{id}` via TanStack Query; sequence pages use the bulk `POST /plates/jobs` endpoint instead of N parallel polls.

## Storage model

The index has three tables (schema version 2):

- **`plates`** — one row per upload. Columns mirror `PlateMeta` (id, filename, dims, mime, size, uploaded_at, sequence_id, frame_number, content_hash). Indexes on `sequence_id`, `content_hash`, `uploaded_at`.
- **`jobs`** — one row per job. Columns: id, plate_id (for single-plate jobs), kind, status, timestamps, error. Composite index on `(plate_id, kind, finished_at DESC)`.
- **`job_plate_members`** — many-to-many for multi-plate jobs (currently `propagate`). Closed the gap that left propagate jobs invisible to per-plate history.

If the index file is deleted or the schema version bumps, the next startup re-scans the JSON sidecars and rebuilds. The index can't get permanently out of sync with disk.

## Frontend state model

- **Zustand store (`lib/store.ts`)** holds editor mode, per-mode job IDs, the matte source queue, paint state.
- **TanStack Query (`lib/useJob.ts`)** polls job status with status-aware backoff (stops on succeeded/failed).
- **Pixi v8 (`PlateViewer`)** owns one `Application` for the component lifetime; src changes swap the sprite's texture in place (the v8 recommended pattern).
- **CSS mask-image** powers the sequence-page Comp view — no Pixi needed for a still preview.

## Key invariants

- `derive_trimap` always returns a uint8 trimap containing each of `{0, 128, 255}`. The defensive border + centroid-seed rescue degenerate masks rather than letting pymatting/ViTMatte raise.
- A matte/refine source URL always resolves to a path under the job's `output_dir` — the `/files/{name:path}` endpoint refuses anything that resolves out.
- A job's in-memory state and its on-disk JSON are equivalent at every status transition. Progress-only updates can lag the index by ≤ 500 ms (throttle).
- Multi-plate jobs are discoverable through every plate they touched — `jobs_for_plate` and `latest_jobs_by_kind` both UNION the direct column and the membership table.

## Adding a new job kind — checklist

1. Add a handler in `backend/carve/jobs/handlers.py` decorated with `@register("kind")`.
2. Add the kind to `JobRunner.GPU_KINDS` (`backend/carve/jobs/runner.py`) if it touches CUDA.
3. Add a Pydantic request schema in `backend/carve/api/schemas.py`.
4. Wire a route in `backend/carve/api/routes_jobs.py`.
5. If the kind operates on multiple plates, ensure params includes `plate_ids` (plural) — the index will populate `job_plate_members` automatically.
6. Add a type + creator function in `frontend/src/lib/api.ts`.
7. Add a UI surface (panel + tab in store / TopBar / ToolRail) — or thread it through a sequence-level endpoint.
