"""HQ-SAM 2 wrapper — drop-in replacement for the prompted-segmentation path.

SAM 2.1 confidently includes bright-background regions (e.g. blown-out window
panes) as foreground when the box prompt touches them. HQ-SAM 2 from the SysCV
fork swaps the mask decoder for a higher-quality head that pushes those false
positives down. Verified on 8217123 frame 200: SAM 2.1 hallucinated a vertical
strip of window as subject, ViTMatte refined it into a bright streak — HQ-SAM 2
excluded the strip, alpha is clean. No regression on clean frames in the same
sequence (raw IoU 0.97-0.99, soft-matte IoU >0.997 after refine).

The renamed `sam2_hq` package lives at /data/carve/external/sam2_hq_pkg so the
upstream facebook `sam2` package can stay installed for video propagation.
"""
from __future__ import annotations

import logging
import threading
from typing import Any

import numpy as np

from carve.config import settings

log = logging.getLogger("carve.models.sam_hq")

_LOCK = threading.Lock()
_PREDICTOR = None


def is_available() -> bool:
    """True iff the HQ-SAM 2 weights file is present on disk."""
    import os
    return bool(settings.sam_hq_checkpoint) and os.path.isfile(settings.sam_hq_checkpoint)


def _load_sam_hq():
    global _PREDICTOR
    with _LOCK:
        if _PREDICTOR is not None:
            return _PREDICTOR

        import torch
        from sam2_hq.build_sam import build_sam2
        from sam2_hq.sam2_image_predictor import SAM2ImagePredictor

        device = settings.device
        log.info(
            "loading HQ-SAM 2 (%s, %s) on %s",
            settings.sam_hq_config, settings.sam_hq_checkpoint, device,
        )
        model = build_sam2(settings.sam_hq_config, settings.sam_hq_checkpoint, device=device)
        _PREDICTOR = SAM2ImagePredictor(model)
        if device == "cuda":
            torch.cuda.empty_cache()
        return _PREDICTOR


def run_prompted(
    image_rgb: np.ndarray,
    points: list[tuple[float, float]] | None = None,
    point_labels: list[int] | None = None,
    box: tuple[float, float, float, float] | None = None,
    multimask: bool = True,
) -> dict[str, Any]:
    """HQ-SAM 2 with the same call signature as carve.models.sam.run_prompted."""
    predictor = _load_sam_hq()
    predictor.set_image(image_rgb)

    np_points = np.asarray(points, dtype=np.float32) if points else None
    np_labels = np.asarray(point_labels, dtype=np.int32) if point_labels else None
    np_box = np.asarray(box, dtype=np.float32) if box else None

    if np_points is None and np_box is None:
        raise ValueError("must provide at least one of points or box")

    masks, scores, _logits = predictor.predict(
        point_coords=np_points,
        point_labels=np_labels,
        box=np_box,
        multimask_output=multimask,
    )
    return {
        "masks": [m.astype(bool) for m in masks],
        "scores": [float(s) for s in scores],
    }


def run_boxes(
    image_rgb: np.ndarray,
    boxes: list[tuple[float, float, float, float]],
    multimask: bool = False,
) -> list[np.ndarray | None]:
    """Mask many boxes against one image cheaply: set_image once (the expensive
    encode), then a decoder pass per box. Returns one bool mask per box (or None
    if SAM produced nothing). Used by the crowd pipeline where a single frame
    yields hundreds of person boxes — calling run_prompted per box would re-encode
    the whole plate each time.
    """
    if not boxes:
        return []
    predictor = _load_sam_hq()
    predictor.set_image(image_rgb)
    out: list[np.ndarray | None] = []
    for b in boxes:
        np_box = np.asarray(b, dtype=np.float32)
        masks, scores, _logits = predictor.predict(
            point_coords=None, point_labels=None, box=np_box, multimask_output=multimask,
        )
        if masks is None or len(masks) == 0:
            out.append(None)
            continue
        idx = int(np.argmax(scores)) if multimask else 0
        out.append(masks[idx].astype(bool))
    return out


def is_loaded() -> bool:
    return _PREDICTOR is not None
