from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from carve.api.schemas import (
    AutoJobRequest,
    CleanPlateJobRequest,
    CrowdJobRequest,
    JobInfo,
    MatteJobRequest,
    PromptJobRequest,
    PropagateJobRequest,
    SearchJobRequest,
)
from carve.jobs import runner
from carve.storage import storage

router = APIRouter(tags=["jobs"])


def _job_info(job) -> JobInfo:
    """Build a JobInfo response, attaching live queue position + depth so
    pending jobs can show "#3 of 7 in queue" without a second API call.
    """
    d = job.to_dict()
    d["queue_position"] = runner.queue_position(job.id)
    d["queue_depth"] = runner.queue_depth()
    return JobInfo(**d)



@router.post("/jobs/auto", response_model=JobInfo)
async def submit_auto(req: AutoJobRequest) -> JobInfo:
    job = runner.submit("auto", req.model_dump())
    return _job_info(job)


@router.post("/jobs/prompt", response_model=JobInfo)
async def submit_prompt(req: PromptJobRequest) -> JobInfo:
    job = runner.submit("prompt", req.model_dump())
    return _job_info(job)


@router.post("/jobs/search", response_model=JobInfo)
async def submit_search(req: SearchJobRequest) -> JobInfo:
    job = runner.submit("search", req.model_dump())
    return _job_info(job)


@router.post("/jobs/crowd", response_model=JobInfo)
async def submit_crowd(req: CrowdJobRequest) -> JobInfo:
    job = runner.submit("crowd", req.model_dump())
    return _job_info(job)


@router.post("/jobs/matte", response_model=JobInfo)
async def submit_matte(req: MatteJobRequest) -> JobInfo:
    # Validate the parent reference up front so a typo or stale id surfaces as
    # 400 at submit time rather than as a generic async failure 30 s later.
    if req.derive_from_job_id:
        parent = runner.get(req.derive_from_job_id)
        if parent is None:
            raise HTTPException(
                status_code=400,
                detail=f"derive_from_job_id {req.derive_from_job_id!r} not found",
            )
        if parent.status.value != "succeeded":
            raise HTTPException(
                status_code=400,
                detail=(
                    f"derive_from_job_id {req.derive_from_job_id!r} status is "
                    f"{parent.status.value!r}, must be 'succeeded'"
                ),
            )
    # Preflight: an all-zero painted mask leads to a generic "source mask is
    # empty" failure 10 s later. Reject up front so the user sees an
    # actionable message immediately ("paint a region first").
    if req.painted_mask_png_b64:
        import base64
        import io

        import numpy as np
        from PIL import Image, UnidentifiedImageError
        try:
            raw = base64.b64decode(req.painted_mask_png_b64, validate=False)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(
                status_code=400, detail="painted_mask_png_b64 is not valid base64",
            ) from e
        try:
            with Image.open(io.BytesIO(raw)) as im:
                arr = np.array(im.convert("L"))
        except UnidentifiedImageError as e:
            raise HTTPException(
                status_code=400, detail="painted_mask_png_b64 is not a decodable PNG",
            ) from e
        if not np.any(arr > 0):
            raise HTTPException(
                status_code=400,
                detail="painted mask is empty — paint a region first, then run matte",
            )
    job = runner.submit("matte", req.model_dump())
    return _job_info(job)


@router.post("/jobs/propagate", response_model=JobInfo)
async def submit_propagate(req: PropagateJobRequest) -> JobInfo:
    """Propagate keyframe masks across a sequence using SAM 2's video predictor."""
    job = runner.submit("propagate", req.model_dump())
    return _job_info(job)


@router.post("/jobs/clean_plate", response_model=JobInfo)
async def submit_clean_plate(req: CleanPlateJobRequest) -> JobInfo:
    """Remove the masked subject across a sequence and inpaint the background.

    Consumes per-frame masks from a prior `propagate` or `matte_video` job
    (identified by `mask_job_id`) and runs ProPainter to produce per-frame
    inpainted PNGs plus a preview MP4.
    """
    job = runner.submit("clean_plate", req.model_dump())
    return _job_info(job)


@router.get("/jobs/queue", response_model=list[JobInfo])
async def list_queue() -> list[JobInfo]:
    """All GPU jobs currently pending or running, in submit order.

    The TopBar queue badge polls this to render "Queue · N" with a popover
    listing each one. Walks the in-memory OrderedDict + filters by status.
    """
    out: list[JobInfo] = []
    for j in runner.list():
        if j.kind not in runner.GPU_KINDS:
            continue
        if j.status.value not in ("pending", "running"):
            continue
        out.append(_job_info(j))
    return out


@router.get("/jobs/{job_id}", response_model=JobInfo)
async def get_job(job_id: str) -> JobInfo:
    job = runner.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"job {job_id} not found")
    return _job_info(job)


@router.delete("/jobs/{job_id}")
async def delete_job(job_id: str):
    """Delete a job — remove the JSON sidecar, the output dir on disk, and
    the SQL index row. Used by the project view's stacked viewer when the
    user wants to drop a stale result.

    Refuses to delete an in-flight job (pending/running) to avoid leaving
    the runner pointing at vanished files. The artist can wait for it to
    settle or fail.
    """
    import shutil
    job = runner.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"job {job_id} not found")
    if job.status.value in {"pending", "running"}:
        raise HTTPException(
            status_code=409,
            detail=f"job is {job.status.value}; wait for it to finish before deleting",
        )

    # Disk cleanup — JSON sidecar + output dir. SQLite mirror updates last.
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
    return {"deleted": job_id}


@router.get("/jobs/{job_id}/files/{name:path}")
async def get_job_file(job_id: str, name: str, download: int = 0):
    # Resolve + assert the result is still inside output_dir, otherwise a
    # request for "../../etc/passwd" would happily traverse out of the job
    # output dir. FastAPI's path param accepts unescaped path traversals
    # so this is the only defence.
    job_root = storage.output_dir(job_id).resolve()
    target = (job_root / name).resolve()
    try:
        target.relative_to(job_root)
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid file path") from None
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="file not found")
    headers = {
        # Job output files are content-addressed by job id; once a job
        # finishes, the bytes never change. Browser cache survives
        # navigations, retries, and tab reopens.
        "Cache-Control": "public, max-age=31536000, immutable",
    }
    if download:
        # ?download=1 → force the browser to save instead of inlining.
        # The Content-Disposition filename lets the user re-find it later.
        headers["Content-Disposition"] = f"attachment; filename=\"{target.name}\""
    return FileResponse(target, headers=headers)
