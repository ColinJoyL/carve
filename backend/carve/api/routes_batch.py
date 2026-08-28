"""Batch endpoints. A "batch" is a parent record that fans out one child job
per plate. The child jobs run through the normal runner + GPU mutex, so they
serialize naturally — no need for special concurrency handling here. We only
record the (batch_id → list of child_job_ids) mapping for progress + zip.
"""
from __future__ import annotations

import asyncio
import io
import json
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from carve.api.schemas import (
    BatchInfo,
    BatchRequest,
    BlueprintStep,
    SequenceApplyInfo,
    SequenceApplyRequest,
)
from carve.config import settings
from carve.jobs.runner import runner
from carve.storage import storage

router = APIRouter(tags=["batch"])


def _batch_dir() -> Path:
    d = settings.storage_root / "batches"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _batch_path(batch_id: str) -> Path:
    return _batch_dir() / f"{batch_id}.json"


def _submit_child(kind: str, plate_id: str, params: dict[str, Any]) -> str:
    """Fan out one child job. Maps batch.kind → runner.submit kind + params."""
    if kind == "auto":
        body = {"plate_id": plate_id, **params}
        return runner.submit("auto", body).id
    if kind == "search":
        text = params.get("text")
        if not text:
            raise HTTPException(status_code=400, detail="batch kind 'search' requires params.text")
        body = {"plate_id": plate_id, **params}
        return runner.submit("search", body).id
    if kind == "matte_birefnet":
        # BiRefNet is the only matte engine that works without a per-plate source mask.
        body = {"plate_id": plate_id, "engine": "birefnet", **params}
        return runner.submit("matte", body).id
    raise HTTPException(status_code=400, detail=f"unsupported batch kind: {kind}")


@router.get("/batches")
async def list_batches(limit: int = 20):
    """List recent batches sorted newest-first. Used by /plates Recent Batches."""
    d = _batch_dir()
    if not d.exists():
        return {"batches": []}
    items: list[BatchInfo] = []
    for f in d.glob("*.json"):
        try:
            items.append(BatchInfo(**json.loads(f.read_text())))
        except Exception:
            continue
    items.sort(key=lambda b: b.created_at, reverse=True)
    return {"batches": [b.model_dump() for b in items[:limit]]}


@router.post("/batch", response_model=BatchInfo)
async def submit_batch(req: BatchRequest) -> BatchInfo:
    batch_id = uuid.uuid4().hex
    child_ids: list[str] = []
    for pid in req.plate_ids:
        # Validate the plate exists before scheduling
        try:
            storage.plate_file(pid)
        except FileNotFoundError as e:
            raise HTTPException(status_code=404, detail=str(e)) from e
        child_ids.append(_submit_child(req.kind, pid, dict(req.params)))

    rec = BatchInfo(
        id=batch_id,
        kind=req.kind,
        plate_ids=list(req.plate_ids),
        child_job_ids=child_ids,
        params=dict(req.params),
        created_at=time.time(),
    )
    _batch_path(batch_id).write_text(rec.model_dump_json(indent=2))
    return rec


@router.get("/batch/{batch_id}", response_model=BatchInfo)
async def get_batch(batch_id: str) -> BatchInfo:
    p = _batch_path(batch_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"batch {batch_id} not found")
    return BatchInfo(**json.loads(p.read_text()))


@router.get("/batch/{batch_id}/status")
async def batch_status(batch_id: str):
    p = _batch_path(batch_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"batch {batch_id} not found")
    rec = BatchInfo(**json.loads(p.read_text()))
    children = [runner.get(jid) for jid in rec.child_job_ids]
    counts = {"pending": 0, "running": 0, "succeeded": 0, "failed": 0}
    for c in children:
        if c is None:
            counts["pending"] += 1
            continue
        counts[c.status.value] += 1
    return {
        "id": batch_id,
        "kind": rec.kind,
        "total": len(rec.child_job_ids),
        **counts,
        "children": [
            {"job_id": jid, "plate_id": pid, "status": (c.status.value if c else "pending")}
            for jid, pid, c in zip(rec.child_job_ids, rec.plate_ids, children, strict=False)
        ],
    }


def _apply_path(apply_id: str) -> Path:
    d = settings.storage_root / "applies"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{apply_id}.json"


@router.post("/sequences/{sequence_id}/apply", response_model=SequenceApplyInfo)
async def apply_blueprint(sequence_id: str, req: SequenceApplyRequest) -> SequenceApplyInfo:
    """Replay a captured blueprint across every frame in a sequence.

    Strategy: submit the chain in *layers*. All step-1 jobs across plates are
    submitted first; the runner's FIFO GPU mutex guarantees they execute before
    any step-2 fires, so step-2 jobs can safely reference step-1's outputs on
    disk via derive_from_job_id.

    This avoids needing a real DAG scheduler — the existing job runner is
    enough as long as we order submissions correctly.
    """
    # Resolve sequence → plate_ids via the index (O(1) lookup).
    seq_rows = storage.index.plates_in_sequence(sequence_id, project_id=req.project_id)
    seq_plates = [r for r in seq_rows if r.get("frame_number") is not None]
    if not seq_plates:
        raise HTTPException(status_code=404, detail=f"sequence {sequence_id!r} not found or empty")

    # Optional frame-range clamp. Inclusive on both ends; None means open.
    lo = req.frame_start
    hi = req.frame_end
    if lo is not None or hi is not None:
        seq_plates = [
            r for r in seq_plates
            if (lo is None or r["frame_number"] >= lo)
            and (hi is None or r["frame_number"] <= hi)
        ]
        if not seq_plates:
            raise HTTPException(
                status_code=400,
                detail=f"frame range [{lo}, {hi}] selected zero frames in sequence",
            )

    plate_ids = [r["id"] for r in seq_plates]

    apply_id = uuid.uuid4().hex
    # chain[i] = job_ids per plate at step i
    chains: list[list[str]] = [[] for _ in req.blueprint]

    # Submit each step's jobs for all plates before moving to the next step.
    for step_idx, step in enumerate(req.blueprint):
        for pid_idx, pid in enumerate(plate_ids):
            body = _build_step_body(step, pid, step_idx, chains, pid_idx)
            try:
                job = runner.submit(_runner_kind(step.op), body)
            except Exception as e:
                # If the runner rejects (e.g. validation fails), record what we
                # have and surface the error.
                raise HTTPException(status_code=400, detail=f"step {step_idx} ({step.op}) submit failed: {e}") from e
            chains[step_idx].append(job.id)

    # Re-arrange chains so each plate has its own list of [step1_id, step2_id, ...]
    per_plate_chains = [[chains[s][i] for s in range(len(req.blueprint))] for i in range(len(plate_ids))]

    info = SequenceApplyInfo(
        id=apply_id,
        sequence_id=sequence_id,
        blueprint=list(req.blueprint),
        plate_ids=plate_ids,
        chain_job_ids=per_plate_chains,
        created_at=time.time(),
    )
    _apply_path(apply_id).write_text(info.model_dump_json(indent=2))
    return info


class _RefineRequest(BaseModel):
    propagate_job_id: str = Field(..., min_length=8)
    engine: str = Field("pymatting", pattern="^(pymatting|vitmatte)$")
    edge_thickness: int = Field(15, ge=1, le=80)
    adaptive_trimap: bool = True
    refine_alpha: bool = True
    estimate_foreground: bool = False
    project_id: str | None = None


@router.post("/sequences/{sequence_id}/refine", response_model=SequenceApplyInfo)
async def refine_from_propagate(sequence_id: str, req: _RefineRequest) -> SequenceApplyInfo:
    """Run a soft-matte pass over every frame in a sequence using a completed
    SAM 2 propagate result as the per-frame source mask.

    Why this exists: BiRefNet is the only matte engine the sequence page can
    run standalone, because pymatting/vitmatte need a per-frame source. SAM 2
    video propagation produces exactly that — a propagated binary mask per
    frame — so this endpoint stitches the two together.

    Returns a SequenceApplyInfo with one job per frame, so the existing
    /applies/{id}/status polling + result-strip code on the frontend Just
    Works without a separate progress endpoint.
    """
    # Resolve sequence frames.
    seq_rows = storage.index.plates_in_sequence(sequence_id, project_id=req.project_id)
    seq_rows = [r for r in seq_rows if r.get("frame_number") is not None]
    if not seq_rows:
        raise HTTPException(status_code=404, detail=f"sequence {sequence_id!r} not found or empty")

    # Validate the source propagate job.
    prop = runner.get(req.propagate_job_id)
    if prop is None:
        raise HTTPException(status_code=404, detail=f"propagate job {req.propagate_job_id} not found")
    if prop.status.value != "succeeded":
        raise HTTPException(
            status_code=400,
            detail=f"propagate job {req.propagate_job_id} status is {prop.status.value!r}, not succeeded",
        )
    if prop.kind != "propagate":
        raise HTTPException(
            status_code=400,
            detail=f"job {req.propagate_job_id} kind is {prop.kind!r}, expected 'propagate'",
        )
    prop_files = (prop.result or {}).get("files", []) or []
    plates_with_prop = {f["plate_id"] for f in prop_files}

    # Submit one matte job per frame that actually has a propagated mask.
    # Build the candidate list first; the actual runner.submit() loop runs
    # in a background task so the HTTP response can return in ~50 ms.
    # Before this, a 337-frame refine blocked the request for 200+ seconds
    # while it scheduled all 337 asyncio tasks (the synchronous for-loop
    # never yielded to the event loop), which tripped the 100 s cloudflared
    # tunnel ceiling and surfaced as "Apply failed: Failed to fetch" in
    # the UI even though the matte runs themselves were succeeding.
    refine_id = uuid.uuid4().hex
    candidates = [
        row for row in sorted(seq_rows, key=lambda r: r["frame_number"])
        if row["id"] in plates_with_prop
    ]
    if not candidates:
        raise HTTPException(
            status_code=400,
            detail="no overlap between sequence and propagate result frames",
        )

    plate_ids: list[str] = [row["id"] for row in candidates]

    # Write a placeholder apply record so /applies/{id}/status returns
    # something sensible the instant the client starts polling — without
    # this the first few polls 404 and the UI flashes "not found".
    info = SequenceApplyInfo(
        id=refine_id,
        sequence_id=sequence_id,
        blueprint=[BlueprintStep(
            op="matte",
            params={"engine": req.engine, "edge_thickness": req.edge_thickness},
            source_step=None,
            source_index=None,
        )],
        plate_ids=plate_ids,
        # Empty chains for now — the background task patches this once each
        # job has a real id. Status polling tolerates missing ids (treats
        # them as "pending" until they appear).
        chain_job_ids=[[] for _ in plate_ids],
        created_at=time.time(),
    )
    _apply_path(refine_id).write_text(info.model_dump_json(indent=2))

    async def _submit_all() -> None:
        chain_job_ids: list[list[str]] = []
        for row in candidates:
            body = {
                "plate_id": row["id"],
                "engine": req.engine,
                "derive_from_job_id": req.propagate_job_id,
                "edge_thickness": req.edge_thickness,
                "adaptive_trimap": req.adaptive_trimap,
                "refine_alpha": req.refine_alpha,
                "estimate_foreground": req.estimate_foreground,
            }
            try:
                job = runner.submit("matte", body)
            except Exception:  # noqa: BLE001
                # One bad submit shouldn't kill the rest. Record an empty
                # chain so the apply file stays well-formed; the rest of
                # the sequence still mattes.
                chain_job_ids.append([])
                continue
            chain_job_ids.append([job.id])
            # Yield every 16 submissions so other coroutines (status polls,
            # other requests) get a turn. Without this, the loop still
            # hogs the event loop for the lifetime of the apply.
            if len(chain_job_ids) % 16 == 0:
                await asyncio.sleep(0)
        # Patch the apply record with the real chain ids once we have them.
        patched = info.model_copy(update={"chain_job_ids": chain_job_ids})
        _apply_path(refine_id).write_text(patched.model_dump_json(indent=2))

    asyncio.create_task(_submit_all())
    return info


def _runner_kind(op: str) -> str:
    return {"auto": "auto", "prompt": "prompt", "search": "search", "crowd": "crowd", "matte": "matte"}[op]


def _build_step_body(
    step: BlueprintStep,
    plate_id: str,
    step_idx: int,
    chains: list[list[str]],
    pid_idx: int,
) -> dict[str, Any]:
    """Build the per-step job body, wiring in source_step → derive_from_job_id."""
    body: dict[str, Any] = {**step.params, "plate_id": plate_id}
    if step.op == "matte":
        # If a source_step is set, point matte at that step's job for this plate.
        if step.source_step is not None and 0 <= step.source_step < step_idx:
            src_job_id = chains[step.source_step][pid_idx]
            body["derive_from_job_id"] = src_job_id
            if step.source_index is not None:
                body["derive_mask_index"] = step.source_index
            # If user didn't pick an engine, default to pymatting (license-clean)
            body.setdefault("engine", "pymatting")
        else:
            # No source step → must be BiRefNet (trimap-free)
            body.setdefault("engine", "birefnet")
    return body


@router.get("/applies/{apply_id}", response_model=SequenceApplyInfo)
async def get_apply(apply_id: str) -> SequenceApplyInfo:
    p = _apply_path(apply_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"apply {apply_id} not found")
    return SequenceApplyInfo(**json.loads(p.read_text()))


@router.get("/applies/{apply_id}/status")
async def apply_status(apply_id: str):
    """Per-step + per-plate progress for a sequence-apply run."""
    p = _apply_path(apply_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"apply {apply_id} not found")
    info = SequenceApplyInfo(**json.loads(p.read_text()))
    # Roll up to "final step succeeded" per plate — that's what matters for the user
    final_ids = [chain[-1] for chain in info.chain_job_ids]
    counts = {"pending": 0, "running": 0, "succeeded": 0, "failed": 0}
    rows = []
    for chain, pid in zip(info.chain_job_ids, info.plate_ids, strict=False):
        statuses = []
        for jid in chain:
            j = runner.get(jid)
            statuses.append(j.status.value if j else "pending")
        # Plate's final status is the latest step's status, unless an earlier step failed
        final = statuses[-1]
        for s in statuses:
            if s == "failed":
                final = "failed"
                break
        counts[final] += 1
        rows.append({"plate_id": pid, "chain_statuses": statuses, "final": final})
    return {
        "id": apply_id,
        "sequence_id": info.sequence_id,
        "total": len(info.plate_ids),
        "n_steps": len(info.blueprint),
        **counts,
        "plates": rows,
        "final_job_ids": final_ids,
    }


@router.get("/sequences/{sequence_id}/export")
async def sequence_export(
    sequence_id: str,
    kind: str = "matte",
    format: str = "exr",
    pad: int = 4,
    project_id: str | None = None,
):
    """Stream a zip of per-frame outputs named to DCC convention:
       `{sequence_id}.{NNNN}.{ext}` so Nuke / AE / Resolve recognise it as a
       proper image sequence.

    - kind: which artefact to pull per plate
       • "source"     — the original uploaded plate (no job required)
       • "matte"      — soft alpha matte from a `matte` job (alpha.png / alpha.exr)
       • "hard_matte" — binary segmentation mask: union of the per-instance
                        layers from the latest segmentation job per frame
                        (search / auto / propagate / crowd / prompt)
       • "comp"       — extracted subject: source plate composited with its
                        latest matte alpha, written as RGBA PNG so background
                        is transparent. Drops straight into Nuke / AE as a
                        ready-to-key sequence.
       • "auto" | "search" | "prompt" — that job kind's primary visualization
                        overlay (legacy; new UI prefers hard_matte)
    - format: "exr" (matte / hard_matte), "png" (any kind, only output for comp)
    - pad: frame-number padding (4 by default, matching `.####.exr`)
    """
    if kind not in {"source", "matte", "hard_matte", "comp", "auto", "search", "prompt"}:
        raise HTTPException(status_code=400, detail=f"unsupported kind {kind!r}")
    if format not in {"exr", "png", "auto"}:
        raise HTTPException(status_code=400, detail=f"unsupported format {format!r}")
    if pad < 1 or pad > 8:
        raise HTTPException(status_code=400, detail="pad must be between 1 and 8")

    seq_plates = storage.index.plates_in_sequence(sequence_id, project_id=project_id)
    seq_plates = [p for p in seq_plates if p.get("frame_number") is not None]
    if not seq_plates:
        raise HTTPException(status_code=404, detail=f"sequence {sequence_id!r} not found or empty")

    # Stable, filesystem-safe sequence stem for the zip name.
    safe_seq = "".join(c if c.isalnum() or c in "._-" else "_" for c in sequence_id)

    # Source-plate path: we don't need the job index at all — just copy each
    # plate file straight in with a DCC-padded name. Format=auto keeps the
    # original extension (jpg/png/exr/etc).
    if kind == "source":
        headers = {
            "Content-Disposition": f'attachment; filename="{safe_seq}_source.zip"',
        }
        return _zip_filestream(headers, _build_source_zip(
            seq_plates, safe_seq, format, pad, sequence_id,
        ))

    # For each frame, pick the most recent succeeded job of `kind` and grab
    # its primary output file. Frames with no matching job are skipped (with
    # a manifest entry so the artist can see which were missing).
    latest = storage.index.latest_jobs_by_kind([p["id"] for p in seq_plates], status="succeeded")

    # Hard-matte path is its own builder: union per-instance layers across
    # whichever segmentation job ran last per frame, then bundle preview MP4
    # exactly like the soft-matte path does.
    if kind == "hard_matte":
        if format not in {"png", "exr"}:
            raise HTTPException(status_code=400, detail="hard_matte format must be png or exr")
        headers = {
            "Content-Disposition": f'attachment; filename="{safe_seq}_hard_matte_{format}.zip"',
        }
        return _zip_filestream(headers, _build_hard_matte_zip(
            seq_plates, latest, safe_seq, format, pad, sequence_id,
        ))

    # Extracted-subject path: composite each plate × its latest matte alpha
    # into an RGBA PNG so the background is transparent. Format-fixed to PNG
    # because EXR-with-alpha would need a separate writer; PNG is what
    # compositors actually want for cut-out delivery.
    if kind == "comp":
        if format not in {"png", "auto"}:
            raise HTTPException(status_code=400, detail="comp export is PNG only")
        headers = {
            "Content-Disposition": f'attachment; filename="{safe_seq}_comp_rgba.zip"',
        }
        return _zip_filestream(headers, _build_comp_zip(
            seq_plates, latest, safe_seq, pad, sequence_id,
        ))

    primary_file_for_format = {
        ("matte", "exr"): "alpha.exr",
        ("matte", "png"): "alpha.png",
        ("auto", "png"): "overlay.png",
        ("search", "png"): "overlay.png",
        ("prompt", "png"): "best.png",
    }
    file_name = primary_file_for_format.get((kind, format))
    if file_name is None:
        raise HTTPException(
            status_code=400,
            detail=f"kind={kind!r} doesn't produce a {format!r} primary output",
        )

    # Build the zip into a real temp file so RAM stays bounded regardless
    # of sequence length — a 200-frame 4K EXR sequence is ~1 GB and would
    # blow up io.BytesIO. The file is unlinked after streaming.
    headers = {
        "Content-Disposition": f'attachment; filename="{safe_seq}_{kind}_{format}.zip"',
    }
    return _zip_filestream(headers, _build_sequence_zip(
        seq_plates, latest, kind, file_name, safe_seq, format, pad, sequence_id,
    ))


@router.get("/sequences/{sequence_id}/export_spline")
async def sequence_export_spline(
    sequence_id: str,
    format: str = "svg",
    max_points: int = 64,
    tracker: str = "lk",
    project_id: str | None = None,
):
    """Animated-spline export — vector outline of the matte per frame.

    Two trackers:
      • `lk`   (default) — extract the outline on frame 0 once, then track
        those exact points through every subsequent frame with cv2
        Lucas-Kanade. Result is temporally correspondent (point i is the
        same physical location across frames) so the roto is animatable.
      • `none` — original tier-1 per-frame contour. No correspondence.

    Output formats:
      • svg  — single multi-frame SVG document with one <g> per frame
      • nuke — a Nuke .nk Roto-node snippet
    """
    if format not in {"svg", "nuke"}:
        raise HTTPException(status_code=400, detail=f"unsupported format {format!r}; use svg or nuke")
    if tracker not in {"lk", "none"}:
        raise HTTPException(status_code=400, detail=f"unsupported tracker {tracker!r}; use lk or none")
    if max_points < 4 or max_points > 1024:
        raise HTTPException(status_code=400, detail="max_points must be between 4 and 1024")

    seq_plates = storage.index.plates_in_sequence(sequence_id, project_id=project_id)
    seq_plates = [p for p in seq_plates if p.get("frame_number") is not None]
    if not seq_plates:
        raise HTTPException(status_code=404, detail=f"sequence {sequence_id!r} not found or empty")

    latest = storage.index.latest_jobs_by_kind(
        [p["id"] for p in seq_plates], status="succeeded",
    )

    import numpy as np
    from PIL import Image
    from carve.utils.spline import (
        SplineFrame,
        alpha_to_outline,
        to_nuke,
        to_svg,
        track_outline_lk,
    )

    frames_out: list[SplineFrame] = []
    missing: list[int] = []

    # Tier-2 path: outline once on the first frame that has a matte, then
    # track. We still emit per-frame SplineFrames, but their `points` come
    # from the tracker rather than per-frame contour extraction.
    if tracker == "lk":
        # Find the first frame that has a matte to seed from.
        seed_idx: int | None = None
        seed_pts: list[tuple[float, float]] | None = None
        for i, plate in enumerate(seq_plates):
            job = latest.get(plate["id"], {}).get("matte")
            if job is None:
                continue
            alpha_path = storage.output_dir(job["id"]) / "alpha.png"
            if not alpha_path.exists():
                continue
            with Image.open(alpha_path) as im:
                alpha = np.array(im.convert("L"))
            pts = alpha_to_outline(alpha, max_points=max_points)
            if pts:
                seed_idx = i
                seed_pts = pts
                break
        if seed_idx is None or seed_pts is None:
            raise HTTPException(
                status_code=400,
                detail=f"No matte alphas found for any frame in sequence {sequence_id!r}. "
                       "Run Matte on this sequence first.",
            )

        # Track from the seed across the full sequence — plate paths in
        # frame_number order so the tracker sees temporal continuity.
        plate_paths = [storage.plate_file(p["id"]) for p in seq_plates]
        # If the seed isn't on frame 0, run the tracker forward from the seed
        # and reuse the seed points for any leading frames. Backward
        # tracking is a future tier-3 nicety.
        forward_paths = plate_paths[seed_idx:]
        forward_tracks = track_outline_lk(forward_paths, seed_pts, max_level=3)
        # Pad with seed points for any leading frames.
        all_tracks = [seed_pts] * seed_idx + forward_tracks

        for plate, pts in zip(seq_plates, all_tracks, strict=False):
            frames_out.append(SplineFrame(
                frame_number=plate["frame_number"],
                width=plate["width"],
                height=plate["height"],
                points=pts,
            ))
    else:
        # Tier-1: independent per-frame contour. Kept for callers that
        # explicitly want it (e.g. quality comparison).
        for plate in seq_plates:
            job = latest.get(plate["id"], {}).get("matte")
            if job is None:
                missing.append(plate["frame_number"])
                continue
            alpha_path = storage.output_dir(job["id"]) / "alpha.png"
            if not alpha_path.exists():
                missing.append(plate["frame_number"])
                continue
            with Image.open(alpha_path) as im:
                alpha = np.array(im.convert("L"))
            pts = alpha_to_outline(alpha, max_points=max_points)
            if not pts:
                missing.append(plate["frame_number"])
                continue
            frames_out.append(SplineFrame(
                frame_number=plate["frame_number"],
                width=plate["width"],
                height=plate["height"],
                points=pts,
            ))

    if not frames_out:
        raise HTTPException(
            status_code=400,
            detail=f"No matte alphas found for any frame in sequence {sequence_id!r}. "
                   "Run Matte on this sequence first.",
        )

    safe_seq = "".join(c if c.isalnum() or c in "._-" else "_" for c in sequence_id)
    if format == "svg":
        body = to_svg(frames_out)
        media = "image/svg+xml"
        ext = "svg"
    else:
        body = to_nuke(frames_out, project_name=safe_seq)
        media = "text/plain"
        ext = "nk"

    # We could stream the body, but spline output is tiny (a few KB even
    # for a 200-frame sequence) — direct Response is simpler.
    from fastapi.responses import Response
    return Response(
        content=body,
        media_type=media,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_seq}_roto.{ext}"',
            "X-Carve-Frames": str(len(frames_out)),
            "X-Carve-Missing-Frames": ",".join(str(m) for m in missing) if missing else "",
        },
    )


@router.get("/batch/{batch_id}/zip")
async def batch_zip(batch_id: str):
    """Stream a zip of every child job's outputs. For Auto: ObjectId EXR.
    For Search: per-instance PNGs. For matte_birefnet: alpha.exr + alpha.png.
    Naming: {plate_filename_stem}/{filename}.
    """
    p = _batch_path(batch_id)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"batch {batch_id} not found")
    rec = BatchInfo(**json.loads(p.read_text()))

    headers = {"Content-Disposition": f'attachment; filename="carve_batch_{batch_id[:8]}.zip"'}
    return _zip_filestream(headers, _build_batch_zip(rec))


# ─── zip streaming helpers ────────────────────────────────────────────────

def _zip_filestream(headers: dict[str, str], build_fn) -> StreamingResponse:
    """Stream a zip via a tempfile rather than io.BytesIO.

    `build_fn` is a closure that takes a path and writes the zip into it.
    We then yield the file in 64 KB chunks and unlink at the end. RAM stays
    flat regardless of zip size; disk peak is one zip.
    """
    import os
    import tempfile

    fd, tmp_path = tempfile.mkstemp(prefix="carve-zip-", suffix=".zip")
    os.close(fd)
    try:
        build_fn(Path(tmp_path))
    except Exception:
        # Clean up before bubbling so we don't leak the half-written zip.
        Path(tmp_path).unlink(missing_ok=True)
        raise

    def _iter():
        try:
            with open(tmp_path, "rb") as fh:
                while True:
                    chunk = fh.read(64 * 1024)
                    if not chunk:
                        return
                    yield chunk
        finally:
            Path(tmp_path).unlink(missing_ok=True)

    return StreamingResponse(_iter(), media_type="application/zip", headers=headers)


def _build_sequence_zip(
    seq_plates: list[dict],
    latest: dict,
    kind: str,
    file_name: str,
    safe_seq: str,
    format: str,
    pad: int,
    sequence_id: str,
):
    def build(tmp_path: Path) -> None:
        missing: list[int] = []
        # Matte jobs by frame, in frame order — needed both for the zip itself
        # and for the preview MP4 we bundle alongside it.
        matte_jobs_by_frame: list[tuple[int, dict]] = []
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for plate in seq_plates:
                frame = plate["frame_number"]
                jobs = latest.get(plate["id"], {})
                job = jobs.get(kind)
                if job is None:
                    missing.append(frame)
                    continue
                src = storage.output_dir(job["id"]) / file_name
                if not src.exists():
                    missing.append(frame)
                    continue
                # Padded DCC-style name: shot.0042.exr
                dst = f"{safe_seq}.{frame:0{pad}d}.{format}"
                zf.write(src, dst)
                matte_jobs_by_frame.append((frame, job))
            # For matte exports, attach a search-overlay MP4 preview so the
            # artist can scrub the result without opening Nuke. The overlay
            # frames come from each matte's upstream search/auto/prompt job
            # (matte job sidecar carries `result.source_job_id`).
            preview_note: str | None = None
            if kind == "matte" and matte_jobs_by_frame:
                preview_mp4 = _render_preview_mp4(matte_jobs_by_frame, pad, safe_seq)
                if preview_mp4 is not None and preview_mp4.exists():
                    zf.write(preview_mp4, f"{safe_seq}_preview.mp4")
                    preview_mp4.unlink(missing_ok=True)
                else:
                    preview_note = "preview MP4 unavailable (no overlay frames or ffmpeg failed)"
            manifest = {
                "sequence_id": sequence_id,
                "kind": kind,
                "format": format,
                "pad": pad,
                "n_frames_total": len(seq_plates),
                "n_frames_exported": len(seq_plates) - len(missing),
                "missing_frames": missing,
                **({"preview_note": preview_note} if preview_note else {}),
            }
            zf.writestr("MANIFEST.json", json.dumps(manifest, indent=2))
    return build


# Order in which we pick a segmentation job for the hard-matte export when
# more than one kind has succeeded for a frame. Higher = preferred. `search`
# wins because it's text-prompted and the artist's primary tool; `propagate`
# next because it's the temporally-tracked path; then crowd / auto / prompt.
_HARD_MATTE_PRIORITY = ("search", "propagate", "crowd", "auto", "prompt")


def _read_union_hard_matte(job: dict, plate_idx: int, plate_id: str) -> Any:
    """Return a uint8 union mask (H×W, 0/255) for `job` as it pertains to
    the frame at `plate_idx`. Returns None if no readable mask is found.

    Picks the right reading strategy by job kind:
       • search / auto / crowd : union of per-instance layer PNGs
       • prompt                : single best.png
       • propagate             : the per-frame file matching this plate_idx
    """
    import numpy as np
    from PIL import Image

    kind = job.get("kind") or ""
    out_dir = storage.output_dir(job["id"])
    result = job.get("result") or {}
    # latest_jobs_by_kind returns stubs without result — hydrate from the
    # on-disk JSON sidecar when we need to find per-plate files (propagate,
    # search, auto, crowd all need it). Without this, only plate 1 with its
    # search/auto job got matched because those code paths have a glob
    # fallback.
    if not result:
        try:
            from carve.jobs.runner import runner as _runner
            full = _runner.get(job["id"])
            if full and full.result:
                result = full.result
        except Exception:  # noqa: BLE001
            pass

    def _read_gray(p: Path) -> Any:
        if not p.exists():
            return None
        with Image.open(p) as im:
            return np.array(im.convert("L"))

    if kind == "prompt":
        return _read_gray(out_dir / "best.png")

    if kind == "propagate":
        # propagate returns {"files": [{"plate_id", "frame_index", "file"}]}.
        # Match the plate_id (most precise — frame_index can drift if the
        # sequence was edited after the job ran).
        files = result.get("files") or []
        chosen = None
        for f in files:
            if f.get("plate_id") == plate_id:
                chosen = f
                break
        if chosen is None and 0 <= plate_idx < len(files):
            chosen = files[plate_idx]
        if chosen is None:
            return None
        return _read_gray(out_dir / chosen["file"])

    # search / auto / crowd : union every per-instance mask we can find.
    if kind == "search":
        layer_names = [inst["file"] for inst in (result.get("instances") or []) if inst.get("file")]
    elif kind == "crowd":
        # crowd handler writes person_{id:04d}.png and a people.json sidecar.
        layer_names = [inst["file"] for inst in (result.get("instances") or []) if inst.get("file")]
    elif kind == "auto":
        layer_names = [m["file"] for m in (result.get("layers") or []) if m.get("file")]
    else:
        return None

    if not layer_names:
        # Fallback: glob whatever is on disk.
        for pattern in ("layer_*.png", "inst_*.png", "person_*.png"):
            layer_names = sorted(p.name for p in out_dir.glob(pattern))
            if layer_names:
                break

    union = None
    for name in layer_names:
        m = _read_gray(out_dir / name)
        if m is None:
            continue
        if union is None:
            union = m
        else:
            union = np.maximum(union, m)
    return union


def _build_hard_matte_zip(
    seq_plates: list[dict],
    latest: dict,
    safe_seq: str,
    format: str,
    pad: int,
    sequence_id: str,
):
    """Per-frame union-binary export. Picks the best available segmentation
    job per frame (priority list above), unions its instances, writes the
    requested format, bundles a preview MP4 from each job's overlay.png."""
    import numpy as np
    from PIL import Image

    from carve.utils.exr import write_alpha_exr

    def build(tmp_path: Path) -> None:
        missing: list[int] = []
        # job + matched plate_id, in frame order — drives the preview MP4
        # the same way the soft-matte exporter does.
        overlay_jobs_by_frame: list[tuple[int, dict]] = []
        kinds_used: dict[str, int] = {}
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for plate_idx, plate in enumerate(seq_plates):
                frame = plate["frame_number"]
                jobs = latest.get(plate["id"], {})
                # Pick the highest-priority kind available for this frame.
                picked_kind = None
                picked_job = None
                for k in _HARD_MATTE_PRIORITY:
                    j = jobs.get(k)
                    if j is not None:
                        picked_kind = k
                        picked_job = j
                        break
                if picked_job is None:
                    missing.append(frame)
                    continue
                mask = _read_union_hard_matte(picked_job, plate_idx, plate["id"])
                if mask is None:
                    missing.append(frame)
                    continue
                kinds_used[picked_kind] = kinds_used.get(picked_kind, 0) + 1
                dst = f"{safe_seq}.{frame:0{pad}d}.{format}"
                if format == "png":
                    # Binary 0/255 PNG; no anti-alias — that's what "hard"
                    # means and what Nuke / Resolve expect for an ID matte.
                    binary = (mask > 127).astype(np.uint8) * 255
                    buf = io.BytesIO()
                    Image.fromarray(binary, mode="L").save(buf, format="PNG", compress_level=6)
                    zf.writestr(dst, buf.getvalue())
                else:  # exr
                    # Single-channel float32 0/1. write_alpha_exr expects an
                    # alpha in [0,1].
                    alpha = (mask > 127).astype(np.float32)
                    tmp_exr = tmp_path.parent / f"_hard_{plate['id']}.exr"
                    write_alpha_exr(tmp_exr, alpha)
                    zf.write(tmp_exr, dst)
                    tmp_exr.unlink(missing_ok=True)
                overlay_jobs_by_frame.append((frame, picked_job))

            # Preview MP4: walk each picked job's own overlay.png (no matte
            # parent chain to follow — the picked job IS the source).
            preview_note: str | None = None
            if overlay_jobs_by_frame:
                preview_mp4 = _render_preview_mp4_from_jobs(
                    overlay_jobs_by_frame, pad, safe_seq,
                )
                if preview_mp4 is not None and preview_mp4.exists():
                    zf.write(preview_mp4, f"{safe_seq}_preview.mp4")
                    preview_mp4.unlink(missing_ok=True)
                else:
                    preview_note = "preview MP4 unavailable (no overlay frames or ffmpeg failed)"

            manifest = {
                "sequence_id": sequence_id,
                "kind": "hard_matte",
                "format": format,
                "pad": pad,
                "n_frames_total": len(seq_plates),
                "n_frames_exported": len(seq_plates) - len(missing),
                "missing_frames": missing,
                "source_kinds_used": kinds_used,
                **({"preview_note": preview_note} if preview_note else {}),
            }
            zf.writestr("MANIFEST.json", json.dumps(manifest, indent=2))

    return build


def _render_preview_mp4_from_jobs(
    jobs_by_frame: list[tuple[int, dict]],
    pad: int,
    safe_seq: str,
) -> Path | None:
    """Concat each job's own overlay.png into a 24 fps MP4. Used by the
    hard-matte path (where each picked job already produced an overlay)."""
    import shutil
    import subprocess
    import tempfile

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return None

    frames: list[tuple[int, Path]] = []
    for frame, job in jobs_by_frame:
        overlay_name = _PARENT_OVERLAY_FILE.get(job.get("kind") or "")
        if overlay_name is None:
            overlay_name = "overlay.png"  # crowd / propagate also use this
        overlay_path = storage.output_dir(job["id"]) / overlay_name
        if overlay_path.exists():
            frames.append((frame, overlay_path))

    if not frames:
        return None

    tmpdir = Path(tempfile.mkdtemp(prefix="carve-hard-preview-"))
    concat_list = tmpdir / "frames.txt"
    lines: list[str] = []
    for _, p in frames:
        lines.append(f"file '{p.as_posix()}'")
        lines.append("duration 0.041667")  # 1/24 s
    lines.append(f"file '{frames[-1][1].as_posix()}'")
    concat_list.write_text("\n".join(lines))

    out_mp4 = tmpdir / f"{safe_seq}_preview.mp4"
    try:
        subprocess.run(
            [
                ffmpeg, "-y", "-f", "concat", "-safe", "0",
                "-i", str(concat_list),
                "-vf", "scale='min(1920,iw)':-2:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=24",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-crf", "20", "-preset", "medium",
                str(out_mp4),
            ],
            check=True,
            capture_output=True,
            timeout=600,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    finally:
        concat_list.unlink(missing_ok=True)
    return out_mp4 if out_mp4.exists() else None


# Map upstream job kind → the overlay PNG that lives in its output dir. These
# are the visualisations the workers already render for the UI, so reusing
# them keeps the preview free of an extra rendering pass.
_PARENT_OVERLAY_FILE = {
    "search": "overlay.png",
    "auto": "overlay.png",
    "prompt": "best.png",
}


def _render_preview_mp4(
    matte_jobs_by_frame: list[tuple[int, dict]],
    pad: int,
    safe_seq: str,
) -> Path | None:
    """Stitch each matte's upstream overlay PNG into a 24 fps preview MP4.

    Returns None when there's nothing to render (no parent overlays found,
    ffmpeg missing, or encode fails). Caller treats None as "skip preview"
    rather than failing the whole export.
    """
    import shutil
    import subprocess
    import tempfile

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return None

    # Walk matte sidecars to find each parent (search/auto/prompt) overlay.
    frames: list[tuple[int, Path]] = []
    for frame, matte_job in matte_jobs_by_frame:
        sidecar = storage.job_path(matte_job["id"])
        if not sidecar.exists():
            continue
        try:
            result = (json.loads(sidecar.read_text()).get("result") or {})
        except Exception:  # noqa: BLE001
            continue
        parent_id = result.get("source_job_id")
        if not parent_id:
            continue
        parent_sidecar = storage.job_path(parent_id)
        if not parent_sidecar.exists():
            continue
        try:
            parent_kind = json.loads(parent_sidecar.read_text()).get("kind")
        except Exception:  # noqa: BLE001
            continue
        overlay_name = _PARENT_OVERLAY_FILE.get(parent_kind)
        if overlay_name is None:
            continue
        overlay_path = storage.output_dir(parent_id) / overlay_name
        if overlay_path.exists():
            frames.append((frame, overlay_path))

    if not frames:
        return None

    # Concat demuxer + 24fps so sparse frame numbers (1002, 1006, 1007, …)
    # play back as a contiguous clip.
    tmpdir = Path(tempfile.mkdtemp(prefix="carve-preview-"))
    concat_list = tmpdir / "frames.txt"
    lines: list[str] = []
    for _, p in frames:
        lines.append(f"file '{p.as_posix()}'")
        lines.append("duration 0.041667")  # 1/24 s
    lines.append(f"file '{frames[-1][1].as_posix()}'")
    concat_list.write_text("\n".join(lines))

    out_mp4 = tmpdir / f"{safe_seq}_preview.mp4"
    try:
        subprocess.run(
            [
                ffmpeg, "-y", "-f", "concat", "-safe", "0",
                "-i", str(concat_list),
                "-vf", "scale='min(1920,iw)':-2:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=24",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-crf", "20", "-preset", "medium",
                str(out_mp4),
            ],
            check=True,
            capture_output=True,
            timeout=600,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    finally:
        concat_list.unlink(missing_ok=True)
    return out_mp4 if out_mp4.exists() else None


def _build_comp_zip(
    seq_plates: list[dict],
    latest: dict,
    safe_seq: str,
    pad: int,
    sequence_id: str,
):
    """Per-frame RGBA PNG export — each plate composited with its latest
    matte alpha so the background is transparent. Drops straight into Nuke /
    AE / Resolve as a ready-to-key cut-out sequence.

    Source priority for the alpha channel:
       1. latest succeeded `matte` job (soft alpha — preferred)
       2. fallback: latest hard-matte source (search / propagate / auto /
          prompt / crowd), unioned per the same priority as hard_matte
          export. Gives a binary 0/255 alpha when no soft matte ran yet.

    Plate frames with NEITHER source are listed in MANIFEST.json's `missing`
    so the artist can see which frames couldn't be cut out.
    """
    import numpy as np
    from PIL import Image

    def build(tmp_path: Path) -> None:
        missing: list[int] = []
        n_soft = 0
        n_hard = 0
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for plate_idx, plate in enumerate(seq_plates):
                frame = plate["frame_number"]
                jobs = latest.get(plate["id"], {})
                alpha: Any = None
                src_kind: str | None = None

                # 1) Prefer soft matte if a `matte` job has run.
                matte_job = jobs.get("matte")
                if matte_job is not None:
                    out_dir = storage.output_dir(matte_job["id"])
                    alpha_path = out_dir / "alpha.png"
                    if alpha_path.exists():
                        with Image.open(alpha_path) as im:
                            alpha = np.array(im.convert("L"))
                        src_kind = "matte"
                        n_soft += 1

                # 2) Fall back to a unioned hard matte if no soft alpha yet.
                if alpha is None:
                    for k in _HARD_MATTE_PRIORITY:
                        j = jobs.get(k)
                        if j is None:
                            continue
                        try:
                            mask = _read_union_hard_matte(j, plate_idx, plate["id"])
                        except Exception:  # noqa: BLE001
                            continue
                        if mask is not None:
                            alpha = (mask > 127).astype(np.uint8) * 255
                            src_kind = f"hard:{k}"
                            n_hard += 1
                            break

                if alpha is None:
                    missing.append(frame)
                    continue

                # Load plate as RGB, resize alpha to plate dims if needed.
                plate_path = storage.plate_file(plate["id"])
                try:
                    with Image.open(plate_path) as im:
                        rgb = im.convert("RGB")
                        rgb_arr = np.array(rgb)
                except Exception:  # noqa: BLE001
                    missing.append(frame)
                    continue

                ph, pw = rgb_arr.shape[:2]
                if alpha.shape != (ph, pw):
                    alpha = np.array(
                        Image.fromarray(alpha.astype(np.uint8)).resize(
                            (pw, ph), Image.Resampling.NEAREST
                        )
                    )

                # Compose RGBA — RGB stays the plate (no pre-multiply), alpha
                # from the matte. Nuke/AE will handle premult on import.
                rgba = np.dstack([rgb_arr, alpha.astype(np.uint8)])
                dst = f"{safe_seq}.{frame:0{pad}d}.png"
                buf = io.BytesIO()
                Image.fromarray(rgba, mode="RGBA").save(
                    buf, format="PNG", compress_level=6
                )
                zf.writestr(dst, buf.getvalue())

            manifest = {
                "sequence_id": sequence_id,
                "kind": "comp",
                "format": "png",
                "pad": pad,
                "n_frames_total": len(seq_plates),
                "n_frames_with_soft_matte": n_soft,
                "n_frames_with_hard_matte_only": n_hard,
                "missing_frames": missing,
                "naming": f"{safe_seq}.<frame>.png  (RGBA)",
                "note": (
                    "Subject extracted as RGBA PNG. Background is transparent."
                    " For best edges, run a soft matte (Fast/Hero/Auto) on every"
                    " frame first — frames using a hard matte fallback have"
                    " aliased edges."
                ),
            }
            zf.writestr("MANIFEST.json", json.dumps(manifest, indent=2))

    return build


def _build_batch_zip(rec: BatchInfo):
    def build(tmp_path: Path) -> None:
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for jid, pid in zip(rec.child_job_ids, rec.plate_ids, strict=False):
                meta = storage.load_plate_meta(pid)
                stem = Path(meta.filename).stem if meta else pid[:8]
                out_dir = storage.output_dir(jid)
                if not out_dir.exists():
                    continue
                for f in sorted(out_dir.iterdir()):
                    if f.is_file():
                        zf.write(f, f"{stem}/{f.name}")
    return build


def _build_source_zip(
    seq_plates: list[dict],
    safe_seq: str,
    format: str,
    pad: int,
    sequence_id: str,
):
    """Pack the original uploaded plates as a DCC-named sequence. format=auto
    preserves each plate's original extension; format=png/exr is ignored for
    source plates (we don't transcode — just copy what's on disk)."""
    def build(tmp_path: Path) -> None:
        missing: list[int] = []
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for plate in seq_plates:
                frame = plate["frame_number"]
                try:
                    src = storage.plate_source_file(plate["id"])
                except FileNotFoundError:
                    missing.append(frame)
                    continue
                ext = src.suffix.lstrip(".") or "bin"
                dst = f"{safe_seq}.{frame:0{pad}d}.{ext}"
                zf.write(src, dst)
            manifest = {
                "sequence_id": sequence_id,
                "kind": "source",
                "format": format,
                "pad": pad,
                "n_frames_total": len(seq_plates),
                "n_frames_exported": len(seq_plates) - len(missing),
                "missing_frames": missing,
            }
            zf.writestr("MANIFEST.json", json.dumps(manifest, indent=2))
    return build


@router.get("/projects/{project_id}/export")
async def project_export(project_id: str, pad: int = 4):
    """Archive an entire project — every sequence's source plates plus the
    latest succeeded outputs of every kind (auto, prompt, search, matte).

    Layout inside the zip:
        <project>/
          MANIFEST.json
          <sequence_id>/
            source/<seq>.NNNN.<ext>
            matte/<seq>.NNNN.png
            matte/<seq>.NNNN.exr
            auto/<seq>.NNNN.png
            search/<seq>.NNNN.png
            prompt/<seq>.NNNN.png

    Only frames that have a job of that kind appear under that sub-folder,
    so a sequence that never ran Auto won't have an auto/ directory.

    Stills (plates with no sequence_id) go under a special `stills/` group.
    """
    if pad < 1 or pad > 8:
        raise HTTPException(status_code=400, detail="pad must be between 1 and 8")

    project = storage.index.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail=f"project {project_id!r} not found")

    safe_proj = "".join(c if c.isalnum() or c in "._-" else "_" for c in project["name"]) or project_id
    sequences = storage.index.list_sequences(project_id=project_id)
    # Stills: every plate in the project that's NOT in any sequence.
    all_plates = storage.index.list_plates(project_id=project_id)
    seq_plate_ids = {row["id"] for _, plates in sequences for row in plates}
    stills = [p for p in all_plates if p["id"] not in seq_plate_ids]

    headers = {
        "Content-Disposition": f'attachment; filename="{safe_proj}_project.zip"',
    }
    return _zip_filestream(
        headers,
        _build_project_zip(project, sequences, stills, safe_proj, pad),
    )


def _build_project_zip(
    project: dict,
    sequences: list[tuple[str, list[dict]]],
    stills: list[dict],
    safe_proj: str,
    pad: int,
):
    """Bundle every sequence + the project's stills + a manifest. Each
    sequence's outputs live under <seq>/<kind>/ so the artist can route a
    single download to their Nuke / AE folder structure without sorting."""
    KIND_PRIMARY = {
        "matte": [("alpha.exr", "exr"), ("alpha.png", "png")],
        "auto":   [("overlay.png", "png")],
        "search": [("overlay.png", "png")],
        "prompt": [("best.png",   "png")],
    }

    def build(tmp_path: Path) -> None:
        manifest: dict[str, Any] = {
            "project": {
                "id": project["id"],
                "name": project["name"],
                "frame_rate": project.get("frame_rate"),
            },
            "sequences": [],
            "stills": [],
        }
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            # ── Per sequence ──────────────────────────────────────────
            for seq_id, seq_plates in sequences:
                safe_seq = "".join(
                    c if c.isalnum() or c in "._-" else "_" for c in seq_id
                )
                # Skip singletons — list_sequences filters them already but
                # be defensive against schema changes.
                if len(seq_plates) < 2:
                    continue
                seq_plates = [p for p in seq_plates if p.get("frame_number") is not None]

                # source/ — always populated.
                for plate in seq_plates:
                    frame = plate["frame_number"]
                    try:
                        src = storage.plate_source_file(plate["id"])
                    except FileNotFoundError:
                        continue
                    ext = src.suffix.lstrip(".") or "bin"
                    zf.write(src, f"{safe_seq}/source/{safe_seq}.{frame:0{pad}d}.{ext}")

                # Output kinds — only the latest succeeded job per (plate, kind).
                latest = storage.index.latest_jobs_by_kind(
                    [p["id"] for p in seq_plates], status="succeeded",
                )
                kind_counts: dict[str, int] = {}
                for kind, file_format_pairs in KIND_PRIMARY.items():
                    for plate in seq_plates:
                        job = latest.get(plate["id"], {}).get(kind)
                        if job is None:
                            continue
                        out_dir = storage.output_dir(job["id"])
                        if not out_dir.exists():
                            continue
                        frame = plate["frame_number"]
                        for fname, fmt in file_format_pairs:
                            src_path = out_dir / fname
                            if not src_path.exists():
                                continue
                            zf.write(
                                src_path,
                                f"{safe_seq}/{kind}/{safe_seq}.{frame:0{pad}d}.{fmt}",
                            )
                        kind_counts[kind] = kind_counts.get(kind, 0) + 1

                manifest["sequences"].append({
                    "id": seq_id,
                    "n_frames": len(seq_plates),
                    "first_frame": seq_plates[0]["frame_number"],
                    "last_frame": seq_plates[-1]["frame_number"],
                    "exported_outputs": kind_counts,
                })

            # ── Stills ────────────────────────────────────────────────
            for plate in stills:
                try:
                    src = storage.plate_source_file(plate["id"])
                except FileNotFoundError:
                    continue
                zf.write(src, f"stills/{plate['filename']}")
                manifest["stills"].append({
                    "id": plate["id"],
                    "filename": plate["filename"],
                    "width": plate.get("width"),
                    "height": plate.get("height"),
                })

            zf.writestr("MANIFEST.json", json.dumps(manifest, indent=2))

    return build
