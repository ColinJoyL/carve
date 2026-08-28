"""Gemini Flash QC over a finished sequence apply.

Browser POSTs an apply_id + a one-line intent description. We pick the
keyframe (first plate's source) plus the middle plate's final-step alpha
matte, ship both to Gemini Flash with a structured-output prompt, and
return {verdict, reason} for the row badge.

The API key lives in the carve-api systemd Environment= only — never in
the repo, logs, or memory.
"""
from __future__ import annotations

import base64
import json
import logging
import mimetypes
import os
import re
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from carve.api.schemas import SequenceApplyInfo
from carve.config import settings
from carve.jobs.runner import runner
from carve.storage import storage

log = logging.getLogger("carve.qc")

router = APIRouter(tags=["qc"])

GEMINI_MODEL = "gemini-2.5-flash"
GEMINI_URL = (
    f"https://generativelanguage.googleapis.com/v1beta/models/"
    f"{GEMINI_MODEL}:generateContent"
)

QC_PROMPT = """You are a senior VFX matte QC reviewer.

Given:
1. KEYFRAME — the original plate the artist picked.
2. ALPHA — the alpha matte the AI produced for one frame of the sequence
   (white = subject kept, black = removed).
3. INTENT — a short line of what the artist meant to isolate.

Judge whether the alpha cleanly isolates the intended subject. Look for:
- subject coverage (holes in the body, missing limbs/hair)
- background bleed (extra blobs in the alpha that shouldn't be there)
- wrong subject entirely (alpha covers a different object)

Reply with strict JSON of the shape:
{"verdict": "ok" | "warn" | "fail", "reason": "<one terse sentence>"}

Use "ok" for usable mattes (small edge fuzz is fine), "warn" for usable
but flawed (minor holes / spill), "fail" for unusable (wrong subject,
gross holes, mostly empty).
"""


class QCRequest(BaseModel):
    apply_id: str = Field(..., min_length=8)
    intent_text: str = Field("", max_length=500)


class QCResponse(BaseModel):
    verdict: str  # "ok" | "warn" | "fail"
    reason: str
    sample_plate_id: str
    sample_job_id: str


def _read_image_b64(path: Path) -> tuple[str, str]:
    """Return (base64_str, mime). Falls back to image/png on unknowns —
    Gemini accepts that for our PNG/JPEG inputs."""
    mime, _ = mimetypes.guess_type(path.name)
    if mime is None:
        mime = "image/png"
    return base64.b64encode(path.read_bytes()).decode("ascii"), mime


def _pick_sample(info: SequenceApplyInfo) -> tuple[str, str]:
    """Pick the keyframe plate + sample matte job. Middle frame gives a
    more honest QC signal than the first frame, which is the keyframe the
    matte was seeded from — propagate drift only shows up later."""
    if not info.plate_ids or not info.chain_job_ids:
        raise HTTPException(status_code=400, detail="apply has no plates")
    mid = len(info.plate_ids) // 2
    chain = info.chain_job_ids[mid]
    if not chain:
        raise HTTPException(status_code=400, detail="apply chain empty at mid")
    return info.plate_ids[mid], chain[-1]


def _parse_verdict(text: str) -> tuple[str, str]:
    """Extract {verdict, reason} from Gemini's reply. Tolerate ```json
    fences and stray prose around the JSON object."""
    # Strip code fences first
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.MULTILINE)
    # Find the first {...} block
    m = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
    if not m:
        return ("warn", f"QC returned non-JSON: {text[:120]}")
    try:
        obj = json.loads(m.group(0))
    except json.JSONDecodeError:
        return ("warn", f"QC JSON parse failed: {m.group(0)[:120]}")
    v = str(obj.get("verdict", "warn")).lower()
    if v not in {"ok", "warn", "fail"}:
        v = "warn"
    r = str(obj.get("reason", "")).strip()[:280] or "no reason given"
    return (v, r)


@router.post("/qc/recipe", response_model=QCResponse)
async def qc_recipe(req: QCRequest) -> QCResponse:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="QC unavailable: GEMINI_API_KEY not set on the server.",
        )

    apply_path = settings.storage_root / "applies" / f"{req.apply_id}.json"
    if not apply_path.exists():
        raise HTTPException(status_code=404, detail=f"apply {req.apply_id} not found")
    info = SequenceApplyInfo(**json.loads(apply_path.read_text()))

    plate_id, job_id = _pick_sample(info)

    job = runner.get(job_id)
    if not job or job.status.value != "succeeded":
        raise HTTPException(
            status_code=400,
            detail=f"sample job {job_id} is not succeeded ({job.status.value if job else 'missing'})",
        )
    alpha_name = (job.result or {}).get("alpha") or "alpha.png"
    alpha_path = storage.output_dir(job_id) / alpha_name
    if not alpha_path.exists():
        raise HTTPException(status_code=500, detail=f"alpha file missing for {job_id}")

    try:
        plate_path = storage.plate_file(plate_id)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e

    plate_b64, plate_mime = _read_image_b64(plate_path)
    alpha_b64, alpha_mime = _read_image_b64(alpha_path)

    intent = req.intent_text.strip() or "(no intent provided)"
    user_text = f"{QC_PROMPT}\n\nINTENT: {intent}"

    body = {
        "contents": [
            {
                "role": "user",
                "parts": [
                    {"text": user_text},
                    {"text": "KEYFRAME:"},
                    {"inline_data": {"mime_type": plate_mime, "data": plate_b64}},
                    {"text": "ALPHA:"},
                    {"inline_data": {"mime_type": alpha_mime, "data": alpha_b64}},
                ],
            }
        ],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }

    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            r = await client.post(
                GEMINI_URL,
                headers={"x-goog-api-key": api_key},
                json=body,
            )
    except httpx.HTTPError as e:
        log.warning("Gemini transport error: %s", e)
        raise HTTPException(status_code=502, detail=f"Gemini transport error: {e}") from e

    if r.status_code >= 400:
        # Strip the key from any echoed URL before logging; Google's error
        # responses sometimes include a `&key=...` fragment.
        body_text = r.text[:400]
        body_text = re.sub(r"key=[^&\s\"']+", "key=***", body_text)
        log.warning("Gemini %s: %s", r.status_code, body_text)
        raise HTTPException(
            status_code=502,
            detail=f"Gemini returned {r.status_code}: {body_text}",
        )

    try:
        payload = r.json()
        candidates = payload.get("candidates") or []
        text_parts = (candidates[0].get("content", {}).get("parts", []) if candidates else [])
        text = "".join(p.get("text", "") for p in text_parts)
    except (KeyError, IndexError, ValueError) as e:
        raise HTTPException(status_code=502, detail=f"Gemini response malformed: {e}") from e

    verdict, reason = _parse_verdict(text)
    return QCResponse(
        verdict=verdict,
        reason=reason,
        sample_plate_id=plate_id,
        sample_job_id=job_id,
    )
