"""Project endpoints — the top-level organisational layer added in schema v3.

A Project is a named folder for plates + sequences. Every plate belongs to
exactly one project; uploads land in the project specified by the upload
form, or in "Default" if none is given.

Routes intentionally mirror the existing /plates and /sequences naming so
project-scoped variants slot in cleanly:
    GET    /projects                   list all (with counts)
    POST   /projects                   create new
    GET    /projects/{id}              one project + member plates/sequences
    PATCH  /projects/{id}              rename / re-fps
    DELETE /projects/{id}              delete; member plates move to Default

The Default project is special — it can be renamed but not deleted. It's
the safety net for old plates and for users who upload without specifying
a project.
"""
from __future__ import annotations

import time
import uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from carve.storage import storage

router = APIRouter(tags=["projects"])


class ProjectCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    description: str | None = Field(None, max_length=2000)
    # 24 fps default matches the "common case" for film/streaming work.
    # Comp leads can override per-project for VFX where 23.976 / 25 / 29.97
    # matter for export naming and playback timing.
    frame_rate: float = Field(24.0, gt=0, le=240)


class ProjectPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    description: str | None = Field(None, max_length=2000)
    frame_rate: float | None = Field(None, gt=0, le=240)


@router.get("/projects")
async def list_projects():
    """All projects, newest-touched first, with inline plate + sequence counts."""
    return {"projects": storage.index.list_projects()}


@router.post("/projects")
async def create_project(req: ProjectCreate):
    """Create a new project. id is a fresh uuid hex; no slug collision
    handling needed because we don't expose names in URLs."""
    pid = uuid.uuid4().hex
    now = time.time()
    storage.index.upsert_project({
        "id": pid,
        "name": req.name,
        "description": req.description,
        "created_at": now,
        "updated_at": now,
        "frame_rate": req.frame_rate,
    })
    return storage.index.get_project(pid)


@router.get("/projects/{project_id}")
async def get_project(project_id: str):
    p = storage.index.get_project(project_id)
    if p is None:
        raise HTTPException(status_code=404, detail=f"project {project_id} not found")

    # Inline the project's member plates + sequences so the project view
    # can load in one round-trip instead of fanning out to /plates and
    # /sequences with the project_id filter.
    plates = storage.index.list_plates(project_id=project_id)
    sequences = []
    for seq_id, frames in storage.index.list_sequences(project_id=project_id):
        sequences.append({
            "id": seq_id,
            "n_frames": len(frames),
            "first_frame": frames[0]["frame_number"],
            "last_frame": frames[-1]["frame_number"],
            "uploaded_at": frames[0]["uploaded_at"],
            "width": frames[0]["width"],
            "height": frames[0]["height"],
            "mime": frames[0]["mime"],
            "plates": frames,
        })

    return {
        **p,
        "plates": plates,
        "sequences": sequences,
    }


@router.patch("/projects/{project_id}")
async def patch_project(project_id: str, req: ProjectPatch):
    p = storage.index.get_project(project_id)
    if p is None:
        raise HTTPException(status_code=404, detail=f"project {project_id} not found")
    merged = {
        **p,
        "name": req.name if req.name is not None else p["name"],
        "description": req.description if req.description is not None else p.get("description"),
        "frame_rate": req.frame_rate if req.frame_rate is not None else p.get("frame_rate", 24.0),
        "updated_at": time.time(),
    }
    storage.index.upsert_project(merged)
    return storage.index.get_project(project_id)


@router.delete("/projects/{project_id}")
async def delete_project(project_id: str):
    """Delete a project. Its plates are reassigned to Default rather than
    deleted, so a wrong click doesn't lose data. The Default project itself
    cannot be deleted — it's the migration safety net for v2-era plates."""
    p = storage.index.get_project(project_id)
    if p is None:
        raise HTTPException(status_code=404, detail=f"project {project_id} not found")
    try:
        moved = storage.index.delete_project(
            project_id,
            reassign_to=storage.index.DEFAULT_PROJECT_ID,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {"deleted": project_id, "moved_plates": moved}
