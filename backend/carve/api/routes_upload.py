from __future__ import annotations

import contextlib
import hashlib
import time

from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from carve.api.schemas import UploadResponse
from carve.config import settings
from carve.storage import storage
from carve.storage.local import PlateMeta, detect_sequence

router = APIRouter(tags=["upload"])

# Conservative dim cap: SAM2's encoder already downsamples to 1024 longest side
# internally, and we re-upsample masks for output. 8K is a sane absolute ceiling
# that protects RAM during PIL decode.
MAX_DIM = 8192

ALLOWED_MIMES = {
    "image/png", "image/jpeg", "image/webp", "image/tiff", "image/bmp",
}

# EXR is handled separately: Pillow can't decode it, so we transcode to PNG
# on ingest. Detected by extension since browsers don't agree on a MIME
# (image/x-exr, image/aces, application/octet-stream all show up in the wild).
EXR_EXTENSIONS = {".exr"}


@router.post("/upload", response_model=UploadResponse)
async def upload_plate(
    file: UploadFile = File(...),
    project_id: str | None = Form(None),
    target_sequence_id: str | None = Form(None),
    target_frame_number: int | None = Form(None),
) -> UploadResponse:
    """Upload a single plate into a project.

    If `project_id` is omitted the upload lands in the Default project (the
    v3 migration safety net). If provided but the project doesn't exist we
    422 — better to surface the typo than silently fall back.

    `target_sequence_id` forces the new plate to join an existing sequence
    instead of relying on detect_sequence to parse it from the filename.
    `target_frame_number` overrides the parsed frame number; if omitted, we
    auto-pick `max(existing frame numbers) + 1` so the user can drop any
    file (no naming convention required) and have it slot in at the end.
    """
    if file.filename is None:
        raise HTTPException(status_code=400, detail="missing filename")
    # Resolve the target project up-front so we never write a plate row with
    # a dangling project_id.
    if project_id is None:
        project_id = storage.index.ensure_default_project()["id"]
    elif storage.index.get_project(project_id) is None:
        raise HTTPException(
            status_code=422,
            detail=f"project_id {project_id!r} doesn't exist",
        )

    # Resolve target-sequence override + the next free frame number. Done
    # before reading the upload bytes so a bad target_sequence_id fails
    # fast without writing anything to disk.
    #
    # NOTE: sequence_id isn't globally unique — the same stem can live in
    # multiple projects (e.g. "sample" in proj A and in proj B). Filter
    # siblings down to THIS project FIRST so a target_sequence_id that
    # exists in another project doesn't trip a false 422 here.
    forced_seq_id: str | None = None
    forced_frame: int | None = None
    if target_sequence_id is not None:
        all_siblings = storage.index.plates_in_sequence(target_sequence_id)
        siblings = [
            s for s in all_siblings
            if s.get("frame_number") is not None
            and s.get("project_id") == project_id
        ]
        if not siblings:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"target_sequence_id {target_sequence_id!r} doesn't exist "
                    f"in project {project_id!r}"
                ),
            )
        forced_seq_id = target_sequence_id
        taken = {int(s["frame_number"]) for s in siblings}
        last_frame = max(taken)
        if target_frame_number is not None:
            # Explicit override always wins.
            forced_frame = int(target_frame_number)
        else:
            # Prefer the filename's own parsed frame number if it slots
            # into a free position in the target sequence — drop
            # sample_01.jpg after sample_04/05 already exist and it
            # lands at frame 1, not frame 6. Falls back to max+1 only
            # when the filename's frame is already taken or unparseable.
            parsed_seq, parsed_frame = detect_sequence(file.filename)
            if (
                parsed_seq is not None
                and parsed_frame is not None
                and parsed_frame not in taken
            ):
                forced_frame = parsed_frame
            else:
                forced_frame = last_frame + 1
    max_bytes = settings.max_upload_mb * 1024 * 1024
    plate_id = storage.new_plate_id()
    written = 0
    hasher = hashlib.sha256()
    target = storage.plate_dir(plate_id)
    target.mkdir(parents=True, exist_ok=True)
    # When appending to an explicit sequence, rename the file on-disk to fit
    # the sequence's `<stem>.NNNN.<ext>` shape. detect_sequence + downstream
    # `/sequences/{id}/export` rely on filenames, and forcing the name here
    # is cheaper than threading the override through everything.
    save_filename = file.filename
    if forced_seq_id is not None and forced_frame is not None:
        ext = (file.filename.rsplit(".", 1)[-1] if "." in file.filename else "jpg").lower()
        save_filename = f"{forced_seq_id}.{forced_frame:04d}.{ext}"
    out_path = target / save_filename
    # Set in the EXR branch below. Hoisted so the error-path cleanup can
    # reference it whether or not we made it that far.
    preview_filename: str | None = None
    try:
        with out_path.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"file exceeds {settings.max_upload_mb} MB",
                    )
                hasher.update(chunk)
                out.write(chunk)

        content_hash = hasher.hexdigest()
        existing_seq_id, _existing_frame = detect_sequence(save_filename)

        # Within-sequence dedup: if the user is appending to (or naturally
        # joining) an existing sequence in this project and the file's
        # bytes match a plate already in that sequence, return the
        # existing one instead of creating an identical-content new
        # frame. Catches the "I dragged the same file twice by accident"
        # case without breaking legit static-plate sequences (those have
        # distinct filenames per frame so each has its own hash).
        in_seq_id = forced_seq_id or existing_seq_id
        if in_seq_id is not None:
            twin = storage.index.find_plate_in_sequence_by_hash(
                content_hash, sequence_id=in_seq_id, project_id=project_id,
            )
            if twin is not None:
                out_path.unlink(missing_ok=True)
                with contextlib.suppress(OSError):
                    target.rmdir()
                return UploadResponse(
                    plate_id=twin["id"],
                    filename=twin["filename"],
                    size_bytes=twin["size_bytes"],
                    width=twin["width"],
                    height=twin["height"],
                    mime=twin["mime"],
                    sequence_id=twin.get("sequence_id"),
                    frame_number=twin.get("frame_number"),
                    preview_filename=twin.get("preview_filename"),
                )

        # Stills dedup: if a plate with this hash already exists as a
        # standalone still in this project, return it instead. Skip when
        # the upload is part of a sequence (covered above) — a sequence
        # frame's bytes can't dedup against an unrelated still upload.
        if existing_seq_id is None and forced_seq_id is None:
            existing = storage.index.find_plate_by_hash(
                content_hash, project_id=project_id,
            )
            if existing is not None:
                out_path.unlink(missing_ok=True)
                with contextlib.suppress(OSError):
                    target.rmdir()
                return UploadResponse(
                    plate_id=existing["id"],
                    filename=existing["filename"],
                    size_bytes=existing["size_bytes"],
                    width=existing["width"],
                    height=existing["height"],
                    mime=existing["mime"],
                    sequence_id=existing.get("sequence_id"),
                    frame_number=existing.get("frame_number"),
                    preview_filename=existing.get("preview_filename"),
                )

        # EXR ingest: preserve the original on disk for hero export, write
        # an sRGB-encoded PNG sidecar (ACES-fitted tonemap when the file's
        # chromaticities header indicates AP0). The matte engines + frontend
        # display consume the preview; the EXR stays as the master copy.
        from PIL import Image, UnidentifiedImageError
        if out_path.suffix.lower() in EXR_EXTENSIONS:
            from carve.utils.exr import read_exr_as_rgb_u8, read_exr_dimensions
            try:
                rgb = read_exr_as_rgb_u8(out_path)
                w, h = read_exr_dimensions(out_path)
            except Exception as e:  # noqa: BLE001
                raise HTTPException(
                    status_code=400,
                    detail=f"can't decode EXR {file.filename!r}: {e}",
                ) from e
            preview_name = out_path.stem + ".preview.png"
            preview_path = out_path.parent / preview_name
            Image.fromarray(rgb, mode="RGB").save(preview_path, format="PNG")
            preview_filename = preview_name
            mime = "image/x-exr"
        else:
            # Validate format + dimensions before we accept the upload
            try:
                with Image.open(out_path) as im:
                    im.verify()  # detects truncated / malformed files
                # `verify` invalidates the image instance; re-open to read header.
                with Image.open(out_path) as im:
                    w, h = im.size
                    mime = Image.MIME.get(im.format or "", "application/octet-stream")
            except UnidentifiedImageError as e:
                raise HTTPException(
                    status_code=415,
                    detail=(
                        f"can't read this file as an image (filename {file.filename!r}); "
                        f"allowed formats: PNG, JPEG, WEBP, TIFF, BMP, EXR"
                    ),
                ) from e
            except Exception as e:  # truncated / corrupt
                raise HTTPException(
                    status_code=400,
                    detail=f"image file looks truncated or corrupt: {e}",
                ) from e

            if mime not in ALLOWED_MIMES:
                raise HTTPException(
                    status_code=415,
                    detail=(
                        f"format {mime!r} not supported; "
                        f"allowed: PNG, JPEG, WEBP, TIFF, BMP, EXR"
                    ),
                )
        if w > MAX_DIM or h > MAX_DIM:
            raise HTTPException(status_code=413, detail=f"image too large: {w}x{h} (max {MAX_DIM} per side)")
        if w < 16 or h < 16:
            raise HTTPException(status_code=400, detail=f"image too small: {w}x{h}")

        # Persist metadata so /plates and /sequences can list later. When
        # the caller forced a target sequence, those values win over the
        # filename-parsed ones.
        if forced_seq_id is not None and forced_frame is not None:
            seq_id, frame = forced_seq_id, forced_frame
        else:
            seq_id, frame = detect_sequence(save_filename)
            # Defensive renumber: if detect_sequence latched onto an
            # existing sequence in this project AND the parsed frame number
            # collides with an existing frame, slide to max+1. Without
            # this, a user dropping `sample_02.jpg` into a project that
            # already has sample frames 1-5 creates a duplicate at frame 2
            # instead of cleanly extending. Sequence membership stays the
            # same — only the frame number is bumped.
            if seq_id is not None and frame is not None:
                existing = storage.index.plates_in_sequence(seq_id)
                existing_in_proj = [
                    s for s in existing
                    if s.get("project_id") == project_id
                    and s.get("frame_number") is not None
                ]
                taken = {int(s["frame_number"]) for s in existing_in_proj}
                if frame in taken:
                    frame = max(taken) + 1
                    # Rename the on-disk file to match the new frame
                    # number so DCC export naming stays correct.
                    ext_part = (
                        save_filename.rsplit(".", 1)[-1]
                        if "." in save_filename else "jpg"
                    ).lower()
                    new_name = f"{seq_id}.{frame:04d}.{ext_part}"
                    new_path = target / new_name
                    if new_path != out_path:
                        out_path.rename(new_path)
                        out_path = new_path
                        save_filename = new_name
                        # Keep the preview sidecar paired with the renamed
                        # source so plate_file lookups still match.
                        if preview_filename:
                            new_preview = f"{new_path.stem}.preview.png"
                            old_preview_path = target / preview_filename
                            if old_preview_path.exists():
                                old_preview_path.rename(target / new_preview)
                            preview_filename = new_preview
        meta = PlateMeta(
            id=plate_id,
            filename=save_filename,
            width=w,
            height=h,
            mime=mime,
            size_bytes=written,
            uploaded_at=time.time(),
            sequence_id=seq_id,
            frame_number=frame,
            content_hash=content_hash,
            project_id=project_id,
            preview_filename=preview_filename,
        )
        storage.save_plate_meta(meta)
        # Bump the project's updated_at so /projects sorts the active one first.
        storage.index.touch_project(project_id)

        return UploadResponse(
            plate_id=plate_id,
            filename=save_filename,
            size_bytes=written,
            width=w,
            height=h,
            mime=mime,
            sequence_id=seq_id,
            frame_number=frame,
            preview_filename=preview_filename,
        )
    except HTTPException:
        out_path.unlink(missing_ok=True)
        if preview_filename:
            (target / preview_filename).unlink(missing_ok=True)
        with contextlib.suppress(OSError):
            target.rmdir()
        raise


@router.get("/plates")
async def list_plates(project_id: str | None = None):
    """List every uploaded plate. Pass `project_id` to scope to one project;
    omit to get every plate across every project (the legacy behaviour the
    /plates page still uses)."""
    rows = storage.index.list_plates(project_id=project_id)
    return {"plates": rows}


@router.get("/sequences")
async def list_sequences(project_id: str | None = None):
    """Group plates by sequence_id. Stills (no sequence) are excluded — they
    live under /plates. Each sequence has its plates sorted by frame_number.
    Pass `project_id` to scope to a single project."""
    sequences = []
    for seq_id, items in storage.index.list_sequences(project_id=project_id):
        # items is already ordered by frame_number from the index, and each
        # row matches the PlateMeta JSON shape the API has always returned.
        sequences.append({
            "id": seq_id,
            "n_frames": len(items),
            "first_frame": items[0]["frame_number"],
            "last_frame": items[-1]["frame_number"],
            "uploaded_at": items[0]["uploaded_at"],
            "plates": items,
        })
    return {"sequences": sequences}


@router.get("/plates/{plate_id}")
async def get_plate(plate_id: str):
    from fastapi.responses import FileResponse

    try:
        path = storage.plate_file(plate_id)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    # Plate IDs are content-addressed (hash-derived), so the file at a
    # given ID never changes. Mark as immutable + cache for a year so
    # browsers stop revalidating on every scrub — the Cloudflare tunnel
    # adds ~3s/RTT.
    return FileResponse(
        path,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@router.get("/plates/{plate_id}/source")
async def get_plate_source(plate_id: str):
    """Serve the original upload — used when an artist wants the master
    EXR back, not the sRGB PNG sidecar that `/plates/{id}` returns."""
    from fastapi.responses import FileResponse

    try:
        path = storage.plate_source_file(plate_id)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return FileResponse(path, filename=path.name)


@router.delete("/plates/{plate_id}")
async def delete_plate(plate_id: str):
    if not storage.delete_plate(plate_id):
        raise HTTPException(status_code=404, detail=f"plate {plate_id} not found")
    return {"deleted": plate_id}


@router.delete("/sequences/{sequence_id}")
async def delete_sequence(sequence_id: str, project_id: str | None = None):
    """Delete every plate in a sequence in one shot.

    Refuses with 409 if any pending/running job references plates in the
    sequence — without this, an in-flight matte/propagate job continues
    after the delete and writes outputs pointing at vanished plates.

    `project_id` scopes the delete to a single project when the same
    sequence stem exists in multiple projects (e.g. "smoke" can live in
    several). Without it, the route falls back to deleting every plate
    with that sequence_id across all projects, which is destructive."""
    from carve.jobs.runner import runner
    matched = storage.index.plates_in_sequence(sequence_id)
    if project_id is not None:
        matched = [p for p in matched if p.get("project_id") == project_id]
    if not matched:
        raise HTTPException(
            status_code=404,
            detail=(
                f"sequence {sequence_id!r} not found"
                + (f" in project {project_id!r}" if project_id else "")
            ),
        )
    plate_id_set = {p["id"] for p in matched}
    # Look for any in-flight job that references one of these plates.
    blocking: list[str] = []
    for pid in plate_id_set:
        for job_row in storage.index.jobs_for_plate(pid):
            if job_row["status"] in {"pending", "running"}:
                blocking.append(job_row["id"])
    if blocking:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{len(blocking)} job(s) still pending/running on this sequence "
                f"({', '.join(blocking[:3])}{'…' if len(blocking) > 3 else ''}). "
                f"Wait for them to finish, or delete those jobs first."
            ),
        )
    # Cancel runner-level state for any jobs that may have just settled
    # since the check above (race-tight; better than nothing).
    for pid in plate_id_set:
        for job_row in storage.index.jobs_for_plate(pid):
            if job_row["status"] in {"pending", "running"}:
                # Race: ignore.
                continue
            _ = runner.get(job_row["id"])  # ensures runner knows it's gone
    removed: list[str] = []
    for p in matched:
        if storage.delete_plate(p["id"]):
            removed.append(p["id"])
    return {"sequence_id": sequence_id, "deleted": removed}


@router.get("/plates/{plate_id}/jobs")
async def plate_jobs(plate_id: str):
    """List every job that referenced this plate, newest finished first.

    Returns index data only — `params` is shimmed to `{plate_id}` and `result`
    is omitted to keep the response small. Callers needing the full payload
    should fetch /jobs/{id}.
    """
    rows = storage.index.jobs_for_plate(plate_id)
    return {
        "jobs": [
            {
                "id": r["id"],
                "kind": r["kind"],
                "status": r["status"],
                "created_at": r["created_at"],
                "finished_at": r["finished_at"],
                "params": {"plate_id": plate_id},
                "result": None,
                "error": r.get("error"),
            }
            for r in rows
        ]
    }


@router.post("/plates/jobs")
async def plates_jobs_bulk(req: dict):
    """Batch lookup: latest succeeded job per kind, for many plates at once.

    Body: `{"plate_ids": ["…", "…", …]}`
    Returns: `{"results": {plate_id: {kind: {id, finished_at}}}}`

    The sequence page calls this once on mount instead of firing one
    listPlateJobs per frame, which scaled badly with sequence length.
    """
    plate_ids = req.get("plate_ids") or []
    if not isinstance(plate_ids, list) or not all(isinstance(p, str) for p in plate_ids):
        raise HTTPException(status_code=400, detail="plate_ids must be a list of strings")
    # The underlying SQL window query is indexed on (plate_id, kind, finished_at)
    # and SQLite's parameter cap (32766) is well above any sequence size we
    # actually see. The frontend chunks larger lists, but defend the backend
    # too so a stray caller doesn't accidentally OOM a worker. Was 500, which
    # broke real projects: video uploads at 24 fps fill 600+ plates inside a
    # 25 s clip and every per-job refresh hit the cap.
    MAX_BULK = 5000
    if len(plate_ids) > MAX_BULK:
        raise HTTPException(
            status_code=400,
            detail=f"too many plate_ids ({len(plate_ids)}, max {MAX_BULK}) — chunk on the client",
        )
    grouped = storage.index.latest_jobs_by_kind(plate_ids, status="succeeded")
    # Strip down to just the fields the frontend needs.
    return {
        "results": {
            pid: {
                kind: {"id": j["id"], "finished_at": j["finished_at"]}
                for kind, j in by_kind.items()
            }
            for pid, by_kind in grouped.items()
        }
    }


@router.post("/plates/jobs/delete-by-kind")
async def delete_plate_jobs_by_kind(req: dict):
    """Bulk-delete every succeeded job of a given kind for a set of plates.

    Body: `{"plate_ids": [...], "kind": "matte"}`
    Returns: `{"deleted": [...job_ids], "skipped": [...job_ids_running]}`

    The sequence-page "× all" button calls this. Without it the UI could only
    remove the latest-per-plate job (what listPlateJobsBulk surfaces), so an
    older successful job would resurface on refresh and look like the delete
    never happened.
    """
    import shutil

    from carve.jobs import runner

    plate_ids = req.get("plate_ids") or []
    kind = req.get("kind")
    if not isinstance(plate_ids, list) or not all(isinstance(p, str) for p in plate_ids):
        raise HTTPException(status_code=400, detail="plate_ids must be a list of strings")
    if not isinstance(kind, str) or not kind:
        raise HTTPException(status_code=400, detail="kind must be a non-empty string")
    if not plate_ids:
        return {"deleted": [], "skipped": []}

    rows = storage.index.jobs_by_kind_for_plates(plate_ids, kind, status="succeeded")
    deleted: list[str] = []
    skipped: list[str] = []
    for row in rows:
        job_id = row["id"]
        # Defence in depth — succeeded jobs shouldn't be in-flight, but if
        # the index lags reality (job was relaunched concurrently) we skip
        # rather than risk yanking files out from under a runner.
        live = runner.get(job_id)
        if live is not None and live.status.value in {"pending", "running"}:
            skipped.append(job_id)
            continue
        sidecar = storage.job_path(job_id)
        out_dir = storage.output_dir(job_id)
        try:
            sidecar.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            shutil.rmtree(out_dir, ignore_errors=True)
        except OSError:
            pass
        storage.index.delete_job(job_id)
        deleted.append(job_id)
    return {"deleted": deleted, "skipped": skipped}


# Allow-list of video MIME types we'll feed to ffmpeg. Anything outside this
# we refuse up-front so we don't hand untrusted bytes to a video decoder.
ALLOWED_VIDEO_MIMES = {"video/mp4", "video/quicktime", "video/x-matroska", "video/webm"}
# Extension fallback — Safari/Chromium occasionally send .mov as
# "application/octet-stream" or "video/x-quicktime"; rather than 415 on the
# user we accept by extension as long as ffmpeg can later refuse.
ALLOWED_VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}
MAX_VIDEO_FRAMES = 2400  # ~100s at 24fps, ~80s at 30fps; one JPEG/frame ≈ 360 MB peak disk for 1080p


@router.post("/upload/video")
async def upload_video(
    file: UploadFile = File(...),
    project_id: str | None = Form(None),
    fps: float | None = Form(None),
):
    """Accept a video file, decode every frame to JPEG via ffmpeg, write each
    one as a plate, group them under a single auto-generated sequence id.

    This is what makes the project's `frame_rate` field load-bearing: the
    user picks a project at 24 fps, drops a 10-second clip, and we get 240
    plates pre-grouped as `<project_name>_video_<timestamp>.0001.jpg` etc.

    Hard cap at MAX_VIDEO_FRAMES so a 4-hour 60fps clip doesn't fill the
    disk by accident.
    """
    import os
    import subprocess
    import tempfile
    import uuid

    if file.filename is None:
        raise HTTPException(status_code=400, detail="missing filename")
    import os as _os
    ext = _os.path.splitext(file.filename)[1].lower()
    if file.content_type not in ALLOWED_VIDEO_MIMES and ext not in ALLOWED_VIDEO_EXTS:
        raise HTTPException(
            status_code=415,
            detail=f"unsupported video {file.content_type!r}/{ext!r}; "
                   f"allowed mimes {sorted(ALLOWED_VIDEO_MIMES)} or "
                   f"extensions {sorted(ALLOWED_VIDEO_EXTS)}",
        )

    # Resolve target project / fps before doing expensive work.
    if project_id is None:
        project_id = storage.index.ensure_default_project()["id"]
    project = storage.index.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=422, detail=f"project_id {project_id!r} doesn't exist")
    extract_fps = float(fps) if fps else float(project["frame_rate"])
    if extract_fps <= 0 or extract_fps > 120:
        raise HTTPException(status_code=400, detail=f"unreasonable fps {extract_fps}")

    # Save the upload to a tempfile so we can hand it to ffmpeg by path.
    max_bytes = settings.max_upload_mb * 1024 * 1024
    written = 0
    with tempfile.NamedTemporaryFile(
        prefix="carve-video-", suffix=os.path.splitext(file.filename)[1] or ".mp4", delete=False,
    ) as tmp:
        try:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"video exceeds {settings.max_upload_mb} MB",
                    )
                tmp.write(chunk)
        except HTTPException:
            try:
                os.unlink(tmp.name)
            except OSError:
                pass
            raise
        tmp_path = tmp.name

    try:
        # Sequence id pattern: <upload-stem>_seq_<short-uuid>. Frame files
        # will be named `<seq_id>.NNNN.jpg` which detect_sequence picks up
        # as a numeric tail.
        import re
        stem = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.splitext(file.filename)[0]) or "video"
        seq_short = uuid.uuid4().hex[:8]
        seq_id = f"{stem}_seq_{seq_short}"

        with tempfile.TemporaryDirectory(prefix="carve-frames-") as frame_dir:
            # -vsync 0 + -frame_pts 1 keeps frame numbers monotonic. -q:v 3
            # is a good visual quality / file size tradeoff for JPEG. The fps
            # filter snaps the input to the chosen rate exactly.
            cmd = [
                "ffmpeg", "-y",
                "-i", tmp_path,
                "-vf", f"fps={extract_fps}",
                "-q:v", "3",
                "-vframes", str(MAX_VIDEO_FRAMES),
                "-start_number", "1",
                f"{frame_dir}/{seq_id}.%04d.jpg",
            ]
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
            if r.returncode != 0:
                raise HTTPException(
                    status_code=400,
                    detail=f"ffmpeg failed: {r.stderr[-400:].strip()}",
                )

            # Iterate emitted frames in order and create plates for each.
            from PIL import Image
            frame_files = sorted(os.listdir(frame_dir))
            if not frame_files:
                raise HTTPException(status_code=400, detail="ffmpeg produced no frames")

            import shutil as _shutil
            plate_ids: list[str] = []
            for fname in frame_files:
                src = os.path.join(frame_dir, fname)
                plate_id = storage.new_plate_id()
                plate_target_dir = storage.plate_dir(plate_id)
                plate_target_dir.mkdir(parents=True, exist_ok=True)
                # Move the frame into its plate dir so subsequent reads
                # use the canonical storage_root path. shutil.move handles
                # cross-device renames (the storage root may live on a
                # different filesystem than the ffmpeg tempdir).
                target = plate_target_dir / fname
                _shutil.move(src, target)

                with Image.open(target) as im:
                    w, h = im.size
                    mime = "image/jpeg"
                # Sequence + frame_number come from the filename we emitted.
                seq_match, frame_num = detect_sequence(fname)
                hasher = hashlib.sha256()
                with open(target, "rb") as fh:
                    for buf in iter(lambda: fh.read(64 * 1024), b""):
                        hasher.update(buf)
                meta = PlateMeta(
                    id=plate_id,
                    filename=fname,
                    width=w,
                    height=h,
                    mime=mime,
                    size_bytes=target.stat().st_size,
                    uploaded_at=time.time(),
                    sequence_id=seq_match or seq_id,
                    frame_number=frame_num,
                    content_hash=hasher.hexdigest(),
                    project_id=project_id,
                )
                storage.save_plate_meta(meta)
                plate_ids.append(plate_id)

            storage.index.touch_project(project_id)
            return {
                "sequence_id": seq_id,
                "n_frames": len(plate_ids),
                "fps": extract_fps,
                "project_id": project_id,
                "plate_ids": plate_ids,
            }
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


# ─── Chunked video upload ────────────────────────────────────────────────
#
# Cloudflare quick-tunnels reliably drop multi-hundred-MB request bodies.
# Split the video client-side into ~5 MB chunks, POST them sequentially,
# and assemble + process server-side. State is one tempfile per upload_id
# tracked in-memory; clients call /finalize to kick off ffmpeg with the
# same body as /upload/video.

import threading as _threading

_CHUNK_LOCK = _threading.Lock()
# upload_id → {"path": tempfile path, "filename": str, "project_id": str|None,
#              "received_bytes": int, "fps": float|None}
_CHUNK_STATE: dict[str, dict[str, Any]] = {}


@router.post("/upload/video/init")
async def upload_video_init(req: dict):
    """Start a chunked video upload. Returns an upload_id the client uses
    for the subsequent /chunk and /finalize calls."""
    import os as _os
    import tempfile as _tempfile
    import uuid as _uuid

    filename = req.get("filename") or "video.mp4"
    if not isinstance(filename, str):
        raise HTTPException(status_code=400, detail="filename must be a string")
    ext = _os.path.splitext(filename)[1].lower()
    if ext not in ALLOWED_VIDEO_EXTS:
        raise HTTPException(
            status_code=415,
            detail=f"unsupported extension {ext!r}; allowed: {sorted(ALLOWED_VIDEO_EXTS)}",
        )
    project_id = req.get("project_id")
    if project_id is None:
        project_id = storage.index.ensure_default_project()["id"]
    elif storage.index.get_project(project_id) is None:
        raise HTTPException(status_code=422, detail=f"project_id {project_id!r} doesn't exist")

    fd, tmp_path = _tempfile.mkstemp(prefix="carve-chunked-", suffix=ext)
    _os.close(fd)
    upload_id = _uuid.uuid4().hex
    with _CHUNK_LOCK:
        _CHUNK_STATE[upload_id] = {
            "path": tmp_path,
            "filename": filename,
            "project_id": project_id,
            "received_bytes": 0,
            "fps": req.get("fps"),
        }
    return {"upload_id": upload_id, "chunk_size_recommended": 5 * 1024 * 1024}


@router.post("/upload/video/chunk/{upload_id}")
async def upload_video_chunk(upload_id: str, file: UploadFile = File(...)):
    """Append one chunk to the in-progress upload's tempfile. Chunks must
    arrive in order; the server doesn't reorder. Returns the running
    total of received bytes so the client can sanity-check progress."""
    import os as _os
    with _CHUNK_LOCK:
        state = _CHUNK_STATE.get(upload_id)
    if state is None:
        raise HTTPException(status_code=404, detail=f"upload_id {upload_id!r} not found or already finalized")
    max_bytes = settings.max_upload_mb * 1024 * 1024
    chunk_data = await file.read()
    if state["received_bytes"] + len(chunk_data) > max_bytes:
        # Clean up the tempfile so we don't leak when a client over-uploads.
        try:
            _os.unlink(state["path"])
        except OSError:
            pass
        with _CHUNK_LOCK:
            _CHUNK_STATE.pop(upload_id, None)
        raise HTTPException(
            status_code=413,
            detail=f"upload exceeded {settings.max_upload_mb} MB cap",
        )
    with open(state["path"], "ab") as fh:
        fh.write(chunk_data)
    state["received_bytes"] += len(chunk_data)
    return {"upload_id": upload_id, "received_bytes": state["received_bytes"]}


@router.post("/upload/video/finalize/{upload_id}")
async def upload_video_finalize(upload_id: str):
    """Assemble the chunks and feed the result through the same ffmpeg
    pipeline as /upload/video. Returns the same response shape so the
    frontend can use the chunked path as a drop-in replacement."""
    import os as _os
    import subprocess as _subprocess
    import tempfile as _tempfile
    import re as _re
    import uuid as _uuid

    with _CHUNK_LOCK:
        state = _CHUNK_STATE.pop(upload_id, None)
    if state is None:
        raise HTTPException(status_code=404, detail=f"upload_id {upload_id!r} not found")
    tmp_path = state["path"]
    project_id = state["project_id"]
    project = storage.index.get_project(project_id)
    if project is None:
        try:
            _os.unlink(tmp_path)
        except OSError:
            pass
        raise HTTPException(status_code=422, detail=f"project_id {project_id!r} disappeared mid-upload")
    extract_fps = float(state.get("fps") or project["frame_rate"])
    if extract_fps <= 0 or extract_fps > 120:
        try:
            _os.unlink(tmp_path)
        except OSError:
            pass
        raise HTTPException(status_code=400, detail=f"unreasonable fps {extract_fps}")
    try:
        stem = _re.sub(r"[^A-Za-z0-9._-]", "_", _os.path.splitext(state["filename"])[0]) or "video"
        seq_short = _uuid.uuid4().hex[:8]
        seq_id = f"{stem}_seq_{seq_short}"
        with _tempfile.TemporaryDirectory(prefix="carve-frames-") as frame_dir:
            cmd = [
                "ffmpeg", "-y",
                "-i", tmp_path,
                "-vf", f"fps={extract_fps}",
                "-q:v", "3",
                "-vframes", str(MAX_VIDEO_FRAMES),
                "-start_number", "1",
                f"{frame_dir}/{seq_id}.%04d.jpg",
            ]
            r = _subprocess.run(cmd, capture_output=True, text=True, timeout=600)
            if r.returncode != 0:
                raise HTTPException(
                    status_code=400,
                    detail=f"ffmpeg failed: {r.stderr[-400:].strip()}",
                )
            from PIL import Image
            frame_files = sorted(_os.listdir(frame_dir))
            if not frame_files:
                raise HTTPException(status_code=400, detail="ffmpeg produced no frames")
            import shutil as _shutil
            plate_ids: list[str] = []
            for fname in frame_files:
                src = _os.path.join(frame_dir, fname)
                plate_id = storage.new_plate_id()
                plate_target_dir = storage.plate_dir(plate_id)
                plate_target_dir.mkdir(parents=True, exist_ok=True)
                target = plate_target_dir / fname
                # shutil.move handles cross-device file moves (storage
                # root and tempdir may be on different filesystems).
                _shutil.move(src, target)
                with Image.open(target) as im:
                    w, h = im.size
                    mime = "image/jpeg"
                seq_match, frame_num = detect_sequence(fname)
                hasher = hashlib.sha256()
                with open(target, "rb") as fh:
                    for buf in iter(lambda: fh.read(64 * 1024), b""):
                        hasher.update(buf)
                meta = PlateMeta(
                    id=plate_id,
                    filename=fname,
                    width=w,
                    height=h,
                    mime=mime,
                    size_bytes=target.stat().st_size,
                    uploaded_at=time.time(),
                    sequence_id=seq_match or seq_id,
                    frame_number=frame_num,
                    content_hash=hasher.hexdigest(),
                    project_id=project_id,
                )
                storage.save_plate_meta(meta)
                plate_ids.append(plate_id)
            storage.index.touch_project(project_id)
            return {
                "sequence_id": seq_id,
                "n_frames": len(plate_ids),
                "fps": extract_fps,
                "project_id": project_id,
                "plate_ids": plate_ids,
            }
    finally:
        try:
            _os.unlink(tmp_path)
        except OSError:
            pass


@router.delete("/upload/video/chunk/{upload_id}")
async def upload_video_abort(upload_id: str):
    """Drop an in-progress chunked upload on the floor. Called by the
    frontend if the user navigates away or cancels mid-upload."""
    import os as _os
    with _CHUNK_LOCK:
        state = _CHUNK_STATE.pop(upload_id, None)
    if state is None:
        return {"aborted": False, "reason": "not found"}
    try:
        _os.unlink(state["path"])
    except OSError:
        pass
    return {"aborted": True}
