"""Gemini Flash client with multimodal vision + function-calling.

Mirrors the proven REST shape in `carve.api.routes_qc` (httpx POST to
generativelanguage…:generateContent, `x-goog-api-key` header, key read from the
environment and scrubbed from any logged error body). Adds two things the QC
path didn't need:

  - `image_part_from_path`: downscale a plate to a small JPEG inline_data part
    so the vision pass is cheap (the routing decision doesn't need 24 MP).
  - `tools` / `systemInstruction` support + a parsed return that separates plain
    text from any `functionCall` parts, so the caller can run a tool loop.

The API key never leaves the server: the browser talks to /chat, /chat talks to
Gemini. Nothing here returns or logs the key.
"""
from __future__ import annotations

import base64
import io
import logging
import os
import re
from pathlib import Path
from typing import Any

import httpx
from PIL import Image

log = logging.getLogger("carve.agent.gemini")

GEMINI_MODEL = "gemini-2.5-flash"
GEMINI_URL = (
    f"https://generativelanguage.googleapis.com/v1beta/models/"
    f"{GEMINI_MODEL}:generateContent"
)


class GeminiError(RuntimeError):
    """Raised for any transport / API / parse failure. Carries a user-safe
    message (key already scrubbed)."""


def api_key() -> str:
    k = os.environ.get("GEMINI_API_KEY")
    if not k:
        raise GeminiError("GEMINI_API_KEY is not set on the server")
    return k


def is_configured() -> bool:
    return bool(os.environ.get("GEMINI_API_KEY"))


def image_part_from_path(path: Path, max_side: int = 1024, quality: int = 85) -> dict[str, Any]:
    """Return an `inline_data` part for `path`, downscaled to `max_side` longest
    edge and re-encoded as JPEG. Keeps the request small enough that the vision
    + routing round-trip stays sub-second on big plates."""
    with Image.open(path) as im:
        im = im.convert("RGB")
        w, h = im.size
        longest = max(w, h)
        if longest > max_side:
            s = max_side / float(longest)
            im = im.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=quality)
    data = base64.b64encode(buf.getvalue()).decode("ascii")
    return {"inline_data": {"mime_type": "image/jpeg", "data": data}}


async def generate(
    contents: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None = None,
    system: str | None = None,
    temperature: float = 0.2,
    timeout: float = 45.0,
) -> dict[str, Any]:
    """One generateContent call. Returns
    `{"text": str, "calls": [{"name", "args"}...], "parts": [...]}`.

    `tools` is a list of functionDeclaration dicts (wrapped here). When present,
    function-calling is left in AUTO mode so Gemini decides whether to call a
    tool or just reply.
    """
    body: dict[str, Any] = {
        "contents": contents,
        "generationConfig": {"temperature": temperature},
    }
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    if tools:
        body["tools"] = [{"functionDeclarations": tools}]
        body["toolConfig"] = {"functionCallingConfig": {"mode": "AUTO"}}

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            r = await client.post(
                GEMINI_URL,
                headers={"x-goog-api-key": api_key()},
                json=body,
            )
    except httpx.HTTPError as e:
        raise GeminiError(f"Gemini transport error: {e}") from e

    if r.status_code >= 400:
        # Google sometimes echoes a `&key=...` fragment in error bodies — scrub
        # it before this string can reach a log or an HTTP response.
        scrubbed = re.sub(r"key=[^&\s\"']+", "key=***", r.text[:400])
        log.warning("Gemini %s: %s", r.status_code, scrubbed)
        raise GeminiError(f"Gemini returned {r.status_code}: {scrubbed}")

    try:
        payload = r.json()
        candidates = payload.get("candidates") or []
        if not candidates:
            # A safety block or empty completion lands here.
            fb = payload.get("promptFeedback", {})
            raise GeminiError(f"Gemini returned no candidates (feedback={fb})")
        parts = candidates[0].get("content", {}).get("parts", []) or []
    except (KeyError, IndexError, ValueError) as e:
        raise GeminiError(f"Gemini response malformed: {e}") from e

    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and "text" in p)
    calls = [
        {"name": p["functionCall"].get("name"), "args": p["functionCall"].get("args", {}) or {}}
        for p in parts
        if isinstance(p, dict) and "functionCall" in p
    ]
    return {"text": text.strip(), "calls": calls, "parts": parts}
