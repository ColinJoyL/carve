"""SAM 3 text-prompted segmentation.

A single text phrase ("person", "the actor in the red shirt") returns every
matching instance in the plate as a separate mask + score + bbox. Different
contract from SAM 2 — no points/boxes here — so it's exposed as its own
"search" job kind rather than wedged into the existing prompt flow.

Weights: facebook/sam3 (gated on HuggingFace, ~6.5 GB). License: SAM License,
permits VFX/commercial use.
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass

import numpy as np

log = logging.getLogger("carve.models.sam3")

_LOCK = threading.Lock()
_MODEL = None
_PROCESSOR = None


@dataclass
class TextInstance:
    """One instance returned for a text prompt."""

    id: int
    mask: np.ndarray  # bool (H, W)
    score: float
    bbox: tuple[int, int, int, int]  # x, y, w, h


def _load_sam3():
    """Lazy-load the SAM 3 image model + processor. Heavy: ~3.4 GB."""
    global _MODEL, _PROCESSOR
    with _LOCK:
        if _MODEL is not None:
            return _PROCESSOR, _MODEL

        import torch
        from sam3.model.sam3_image_processor import Sam3Processor
        from sam3.model_builder import build_sam3_image_model

        log.info("loading SAM 3 image model")
        # NOTE: enable_inst_interactivity must stay True. With False, some
        # decoder layers aren't initialized and forward() hits a BF16/FP32
        # dtype mismatch at `F.linear`. We don't actually expose the point/box
        # surface — just the text path — but the model loads more cleanly with
        # the flag on.
        model = build_sam3_image_model(
            load_from_HF=True,
            enable_segmentation=True,
            enable_inst_interactivity=True,
        )
        processor = Sam3Processor(model)
        _MODEL = model
        _PROCESSOR = processor
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        return processor, model


def run_text_search(
    image_rgb: np.ndarray,
    text: str,
    max_instances: int = 30,
    score_threshold: float = 0.0,
) -> list[TextInstance]:
    """Find every instance matching `text` in the plate. Returns the top
    `max_instances` ranked by score (and filtered by `score_threshold`).
    """
    import torch
    from PIL import Image
    processor, _model = _load_sam3()
    pil = Image.fromarray(image_rgb)

    # SAM 3's multiplex wrapper enters a bf16 autocast context at __init__
    # time. That context is THREAD-LOCAL, so when the model is loaded in the
    # warmup thread and called in the asyncio handler thread, the autocast
    # isn't active and Linear hits a BF16/FP32 dtype mismatch. Re-enter
    # autocast here so the handler thread matches the spike script's state.
    with torch.autocast(device_type="cuda", dtype=torch.bfloat16), torch.no_grad():
        state = processor.set_image(pil)
        result = processor.set_text_prompt(state=state, prompt=text)

    masks = result.get("masks", [])
    scores = result.get("scores", [])

    out: list[TextInstance] = []
    for i, (m, s) in enumerate(zip(masks, scores, strict=False)):
        m_np = m.cpu().numpy() if hasattr(m, "cpu") else np.asarray(m)
        m_np = np.squeeze(m_np)
        if m_np.dtype != bool:
            m_np = m_np > 0.5
        score = float(s)
        if score < score_threshold:
            continue
        ys, xs = np.where(m_np)
        if ys.size == 0:
            continue
        x, y = int(xs.min()), int(ys.min())
        w, h = int(xs.max() - x + 1), int(ys.max() - y + 1)
        out.append(TextInstance(id=i + 1, mask=m_np, score=score, bbox=(x, y, w, h)))

    # Rank by score descending so the strongest match is always index 0
    out.sort(key=lambda x: -x.score)
    return out[:max_instances]


def is_loaded() -> bool:
    return _MODEL is not None and _PROCESSOR is not None


def warmup() -> None:
    """Load SAM 3 first, before SAM 2 / ViTMatte / BiRefNet. Otherwise those
    models leave torch autocast / dtype defaults in a state that causes
    SAM 3's matmul to mix BF16 and FP32 at runtime. Cost: ~10s at startup."""
    _load_sam3()
