# Changelog

Reverse-chronological. Highlights only — full history in `git log`.

## Unreleased

- Backend: atomic JSON writes (tempfile + rename) so a kill mid-write can't truncate a sidecar.
- Backend: job runner eviction is status-aware — pending/running jobs never get popped from the in-memory map.
- Backend: TTL purge for stale job sidecars + output dirs on startup (`CARVE_JOB_TTL_DAYS`, default 14).
- Backend: SAM 2 propagate now resamples mixed-dim sequences to the keyframe's dims before init.
- Backend: zip exports stream from a tempfile rather than `io.BytesIO`, keeping RAM flat regardless of sequence size.
- Frontend: sequence-page Propagate card always renders with a disabled state explaining the precondition when no seed mask exists.
- Frontend: Refine card is restored on page reload (propagate job id is hydrated from the SQL index).
- Frontend: `/plates` first-run empty state with an "Upload plates →" CTA.
- Frontend: help overlay clarifies V means mode-switch in the editor and viewer-cycle on sequence pages, plus paint shortcuts.

## 2026-05-16

- Trimap `derive_trimap`: defensive 1-pixel border + centroid foreground seed when the dilated band wraps the frame; force odd kernel ≥ 3 px.
- Matte engines on sequences: `POST /sequences/{id}/refine` fans out per-frame pymatting/ViTMatte using a completed propagate as source. New "Refine propagated mattes" panel on the sequence page.
- Sequence viewer: Comp toggle (plate × alpha over checker) for any soft-matte result.
- SAM 2 video propagation: new `propagate` job kind + `POST /jobs/propagate` + "Propagate frame N → M frames" button on sequence page. `_load_parent_mask` routes propagate results back into matte by plate_id.
- Mask paint/erase brush in Matte mode: paint, erase, undo, clear; painted mask flows into the matte handler as `painted_mask_png_b64`.
- Frame-range clamp on sequence applies + 4 audit fixes that came out of the deep audits (path-traversal in `/jobs/{id}/files/{name:path}`, MaskPainter export classifying every pixel as fg, comp Pixi mask rendering twice, BatchResults fallback URL).
- SAM 2 video predictor mixed-dim handling.
- Job index v2 with `job_plate_members` so multi-plate jobs (propagate) surface on every member plate's history.

## 2026-05-15

- Comp / Frame range / padded EXR sequence export / cheat-sheet overlay + onboarding hint.
- Sequence page redesigned: single big viewer + Original/Result/Comp toggle + two-track timeline (plates + results), with hydration via the new bulk endpoint.
- PlateViewer split into mount-once Application + per-`src` texture swap (Pixi v8 recommended pattern). Removes the black-canvas init race.
- SQLite index (stdlib `sqlite3`, WAL) replaces filesystem scans on `list_plates`, `plates_jobs`, content-hash dedup, sequence grouping. `POST /plates/jobs` bulk endpoint added. ~3 orders of magnitude faster at 500-plate scale.
- Dedup uploads by SHA-256 of bytes — same image returns the same plate_id.

## 2026-05-14

- Sequence breadcrumb + delete + chain Search → Matte on the sequence page.
- Blueprint replay across sequences (chains of ops submitted in layers so the FIFO mutex orders them correctly).
- Multi-plate uploads + sequence detection from filename patterns.
- SAM 3 (text-prompted segmentation) integrated as a fourth "Search" mode.
- Three matte engines (Fast / Hero / Auto = pymatting / ViTMatte / BiRefNet).
- UI overhaul to a pro VFX shell (top bar / tool rail / status bar / overlay).
