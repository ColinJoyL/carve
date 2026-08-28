"""Conversational canvas endpoint: POST /chat.

The browser uploads a plate (reusing the existing /upload route), then chats.
Each turn:

  1. Gemini Flash VISION-analyzes the uploaded plate + the message and picks one
     tool, choosing a `target` grounded in what is actually visible.
  2. We dispatch the chosen op through the existing job runner (`runner.submit`)
     so it respects the single GPU mutex and writes outputs to the same
     /jobs/{id}/files/{name} surface every other result uses.
  3. The job result is fed back to Gemini (with the result overlay image) for a
     short natural-language confirmation, and a layer descriptor is returned for
     the canvas to render.

Purely additive: this never touches the core handlers, only calls them with the
same params the REST job routes already accept. If GEMINI_API_KEY is unset the
endpoint 503s and nothing else is affected.
"""
from __future__ import annotations

import asyncio
import base64
import io
import logging
import time
from pathlib import Path
from typing import Any, Literal

import numpy as np
from fastapi import APIRouter, HTTPException
from PIL import Image
from pydantic import BaseModel, Field

from carve.agent import gemini
from carve.jobs import runner as runner_mod
from carve.jobs.runner import runner
from carve.storage import storage

log = logging.getLogger("carve.chat")

router = APIRouter(tags=["chat"])

SYSTEM = """You are Carve, an AI VFX segmentation and matting assistant. You operate on the SINGLE image the user has uploaded, shown to you in the conversation.

Workflow for every request:
1. First VISUALLY ANALYZE the uploaded image — note what subjects, people, objects and regions are actually present.
2. Then choose EXACTLY ONE tool that best fulfils the user's request. Pick a `target` that names something you can actually see, refining the user's wording to match the image (e.g. user says "the car" and you see one red car → target "red car").
3. If the user is only chatting, greeting, or asking what is in the image, just reply in plain text WITHOUT calling a tool.

Guidance:
- "matte", "mask out", "cut out", "roto", "isolate", "extract", "separate" → make_matte.
- "select / find / segment / show me all the X" → segment_subject.
- Every individual person in a dense crowd (for crowd simulation) → segment_crowd.
- "break into regions / layers", "segment everything" with no specific target → auto_regions.

Keep replies short and production-focused. Never invent results you have not been given."""


# ── Tool declarations (OpenAPI subset Gemini accepts) ───────────────────────
TOOLS: list[dict[str, Any]] = [
    {
        "name": "make_matte",
        "description": (
            "Produce a soft black-and-white alpha matte that isolates a subject. "
            "Use for matte/mask/cutout/roto/isolate/extract/separate requests. "
            "Outputs a soft-edged alpha (good for hair/edges) plus PNG + EXR."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "target": {
                    "type": "string",
                    "description": "What to isolate, as a concrete noun phrase visible in the image (e.g. 'the red car', 'the woman in front', 'all the people').",
                },
                "whole_foreground": {
                    "type": "boolean",
                    "description": "True when the user wants the entire main foreground subject rather than a specific named object (a trimap-free model is used).",
                },
                "many": {
                    "type": "boolean",
                    "description": "True for plural/collective targets ('all the people'); the matte then covers every matching instance as one alpha.",
                },
                "soft": {
                    "type": "boolean",
                    "description": "True (default) for soft feathered edges; false for a hard binary matte.",
                },
            },
            "required": ["target"],
        },
    },
    {
        "name": "segment_subject",
        "description": (
            "Find and mask every instance matching a text description, returning a "
            "colored overlay plus one mask per instance (NOT a soft matte). Use for "
            "'select/find/segment/show me all the X'."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "target": {"type": "string", "description": "Concrete noun phrase visible in the image."},
                "many": {"type": "boolean", "description": "True for plural/collective targets (raises the instance cap)."},
            },
            "required": ["target"],
        },
    },
    {
        "name": "segment_crowd",
        "description": (
            "Segment EVERY individual person in a dense crowd as separate instances, "
            "tuned for crowd simulation (zero pixel drop, no chairs). Use when the user "
            "wants all people in a stadium/crowd scene segmented individually."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "auto_regions",
        "description": (
            "Automatically discover ALL distinct regions/objects in the image with no "
            "text prompt. Use for 'break this into regions/layers' or 'segment everything'."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "fine": {"type": "boolean", "description": "True for finer/more granular regions (slower)."},
                "label": {"type": "boolean", "description": "True to attach best-guess names to each region."},
            },
        },
    },
]


# ── Request / response schemas ──────────────────────────────────────────────
class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field("", max_length=4000)


class ChatRequest(BaseModel):
    plate_id: str = Field(..., min_length=1)
    message: str = Field(..., min_length=1, max_length=2000)
    history: list[ChatMessage] = Field(default_factory=list)


class Layer(BaseModel):
    job_id: str
    kind: str
    name: str
    overlay_url: str | None = None
    alpha_url: str | None = None
    exr_url: str | None = None
    zip_url: str | None = None
    instances: list[dict[str, Any]] = Field(default_factory=list)
    coverage: float | None = None
    frame: list[int] | None = None


class ChatResponse(BaseModel):
    reply: str
    tool: str | None = None
    layers: list[Layer] = Field(default_factory=list)


# ── Job orchestration helpers ───────────────────────────────────────────────
async def _await_job(job_id: str, timeout: float = 600.0):
    """Block until a submitted job settles. The runner runs jobs as asyncio
    tasks on this same loop, so awaiting here lets them progress."""
    t0 = time.time()
    while True:
        job = runner.get(job_id)
        if job is None:
            raise RuntimeError(f"job {job_id} disappeared")
        status = job.status.value if hasattr(job.status, "value") else str(job.status)
        if status == "succeeded":
            return job
        if status == "failed":
            raise RuntimeError(job.error or "job failed")
        if time.time() - t0 > timeout:
            raise RuntimeError(f"job {job_id} timed out after {timeout:.0f}s")
        await asyncio.sleep(0.4)


def _file_url(job_id: str, name: str | None) -> str | None:
    return f"/jobs/{job_id}/files/{name}" if name else None


def _union_png_b64(job_id: str, instances: list[dict[str, Any]]) -> str:
    """OR every instance mask PNG into one white-on-black PNG, base64-encoded —
    fed to the matte handler's `painted_mask_png_b64` source so a grouped
    target ('all the people') becomes a single soft alpha."""
    out = storage.output_dir(job_id)
    acc: np.ndarray | None = None
    for inst in instances:
        path = out / inst["file"]
        a = np.array(Image.open(path).convert("L"))
        acc = a if acc is None else np.maximum(acc, a)
    if acc is None:
        raise RuntimeError("no instances to matte")
    buf = io.BytesIO()
    Image.fromarray(((acc > 127).astype("uint8") * 255)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


async def _run_search(plate_id: str, target: str, many: bool):
    job = runner.submit("search", {
        "plate_id": plate_id,
        "text": target,
        "max_instances": 100 if many else 30,
        "score_threshold": 0.0,
        "engine": "sam3",
        "expand_query": True,
    })
    return await _await_job(job.id)


async def _execute_tool(name: str, args: dict[str, Any], plate_id: str) -> tuple[Layer, dict[str, Any]]:
    """Dispatch one Gemini tool call → job(s) → (Layer, summary-for-Gemini).
    The summary is the structured functionResponse fed back to the model."""
    if name == "segment_crowd":
        job = await _await_job(runner.submit("crowd", {"plate_id": plate_id, "engine": "sam3"}).id)
        res = job.result or {}
        layer = Layer(
            job_id=job.id, kind="crowd", name="Crowd — all people",
            overlay_url=_file_url(job.id, res.get("overlay")),
            exr_url=_file_url(job.id, res.get("exr")),
            zip_url=_file_url(job.id, res.get("export_zip")),
            instances=res.get("instances", []),
            coverage=res.get("coverage"), frame=res.get("frame"),
        )
        return layer, {"n_people": res.get("n_people"), "coverage": res.get("coverage")}

    if name == "auto_regions":
        job = await _await_job(runner.submit("auto", {
            "plate_id": plate_id,
            "max_masks": 100,
            "crop_n_layers": 1 if args.get("fine") else 0,
            "label_regions": bool(args.get("label", False)),
            "export_all_exr": True,
        }).id)
        res = job.result or {}
        layer = Layer(
            job_id=job.id, kind="auto", name="Auto regions",
            overlay_url=_file_url(job.id, res.get("overlay")),
            exr_url=_file_url(job.id, res.get("exr")),
            instances=res.get("layers", []),
        )
        return layer, {"n_masks": res.get("n_masks")}

    if name == "segment_subject":
        target = str(args.get("target", "")).strip() or "subject"
        many = bool(args.get("many", False))
        job = await _run_search(plate_id, target, many)
        res = job.result or {}
        layer = Layer(
            job_id=job.id, kind="search", name=f"Segment: {target}",
            overlay_url=_file_url(job.id, res.get("overlay")),
            instances=res.get("instances", []),
        )
        return layer, {"target": target, "n_instances": res.get("n_instances")}

    if name == "make_matte":
        target = str(args.get("target", "")).strip()
        soft = bool(args.get("soft", True))
        whole = bool(args.get("whole_foreground", False))
        many = bool(args.get("many", False))

        if whole or not target:
            # Trimap-free: BiRefNet predicts alpha straight from the plate.
            job = await _await_job(runner.submit("matte", {
                "plate_id": plate_id, "engine": "birefnet", "refine_alpha": soft,
            }).id)
            res = job.result or {}
            layer = Layer(
                job_id=job.id, kind="matte", name="Matte: foreground",
                alpha_url=_file_url(job.id, res.get("alpha")),
                exr_url=_file_url(job.id, res.get("alpha_exr")),
            )
            return layer, {"engine": "birefnet", "target": "foreground"}

        # Localized: find the subject(s), then matte. A grouped target becomes a
        # union mask fed via the painted-mask source so one soft alpha covers
        # everything matching; a single subject derives directly from search.
        search_job = await _run_search(plate_id, target, many)
        sres = search_job.result or {}
        instances = sres.get("instances", [])
        if not instances:
            layer = Layer(
                job_id=search_job.id, kind="search", name=f"Segment: {target}",
                overlay_url=_file_url(search_job.id, sres.get("overlay")),
                instances=[],
            )
            return layer, {"target": target, "n_instances": 0,
                           "warning": "no instances matched; nothing to matte"}

        matte_params: dict[str, Any] = {
            "plate_id": plate_id, "engine": "pymatting", "refine_alpha": soft,
        }
        if many and len(instances) > 1:
            matte_params["painted_mask_png_b64"] = _union_png_b64(search_job.id, instances)
        else:
            matte_params["derive_from_job_id"] = search_job.id
            matte_params["derive_mask_index"] = 0

        matte_job = await _await_job(runner.submit("matte", matte_params).id)
        mres = matte_job.result or {}
        layer = Layer(
            job_id=matte_job.id, kind="matte", name=f"Matte: {target}",
            alpha_url=_file_url(matte_job.id, mres.get("alpha")),
            exr_url=_file_url(matte_job.id, mres.get("alpha_exr")),
            overlay_url=_file_url(search_job.id, sres.get("overlay")),
        )
        return layer, {"target": target, "engine": "pymatting",
                       "n_instances": len(instances)}

    raise RuntimeError(f"unknown tool {name!r}")


def _overlay_path_for(layer: Layer) -> Path | None:
    """Local path to the best result image to show Gemini for visual QC."""
    rel = layer.overlay_url or layer.alpha_url
    if not rel:
        return None
    # rel == /jobs/{id}/files/{name}
    parts = rel.strip("/").split("/")
    if len(parts) >= 4 and parts[0] == "jobs" and parts[2] == "files":
        return storage.output_dir(parts[1]) / "/".join(parts[3:])
    return None


# ── Endpoint ────────────────────────────────────────────────────────────────
@router.post("/chat", response_model=ChatResponse)
async def chat(req: ChatRequest) -> ChatResponse:
    if not gemini.is_configured():
        raise HTTPException(status_code=503, detail="chat unavailable: GEMINI_API_KEY not set on the server")

    try:
        plate_path = storage.plate_file(req.plate_id)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e

    img_part = gemini.image_part_from_path(plate_path)

    # History → contents (cap to keep the prompt small); image rides on the
    # current user turn so the vision analysis sees the live plate.
    contents: list[dict[str, Any]] = []
    for m in req.history[-8:]:
        contents.append({
            "role": "user" if m.role == "user" else "model",
            "parts": [{"text": m.content}],
        })
    contents.append({"role": "user", "parts": [{"text": req.message}, img_part]})

    try:
        first = await gemini.generate(contents, tools=TOOLS, system=SYSTEM)
    except gemini.GeminiError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e

    if not first["calls"]:
        # Pure conversation / vision Q&A — no op to run.
        return ChatResponse(reply=first["text"] or "(no reply)", tool=None, layers=[])

    call = first["calls"][0]
    name = call["name"]
    args = call["args"]
    log.info("chat tool call", extra={"tool": name, "tool_args": args, "plate_id": req.plate_id})

    try:
        layer, summary = await _execute_tool(name, args, req.plate_id)
    except Exception as e:  # noqa: BLE001 — surface as a graceful chat reply
        log.warning("chat tool %s failed: %s", name, e)
        return ChatResponse(
            reply=f"I tried to run `{name}` but it failed: {e}",
            tool=name, layers=[],
        )

    # Feed the structured result back + the result image for a visual QC reply.
    contents.append({"role": "model", "parts": [{"functionCall": {"name": name, "args": args}}]})
    contents.append({"role": "user", "parts": [{"functionResponse": {"name": name, "response": summary}}]})
    qc_parts: list[dict[str, Any]] = [{
        "text": "This is the result you produced. In one or two sentences, confirm to the "
                "user what you isolated and whether it looks clean, or flag any obvious problem.",
    }]
    ov = _overlay_path_for(layer)
    if ov is not None and ov.exists():
        qc_parts.append(gemini.image_part_from_path(ov))
    contents.append({"role": "user", "parts": qc_parts})

    try:
        final = await gemini.generate(contents, system=SYSTEM)
        reply = final["text"]
    except gemini.GeminiError as e:
        log.warning("chat QC reply failed: %s", e)
        reply = ""
    if not reply:
        reply = f"Done — produced {layer.name}."

    return ChatResponse(reply=reply, tool=name, layers=[layer])
