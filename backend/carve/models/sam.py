from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from typing import Any

import numpy as np

from carve.config import settings

log = logging.getLogger("carve.models.sam")

_LOCK = threading.Lock()
_PREDICTOR = None  # SAM2ImagePredictor — owns the SAM2 model


@dataclass
class AutoMask:
    """One mask from auto-segmentation."""

    id: int
    mask: np.ndarray  # bool, (H, W)
    area: int
    bbox: tuple[int, int, int, int]  # x, y, w, h
    predicted_iou: float
    stability_score: float


def _load_sam2():
    """Import + load SAM2. Returns predictor (holds the shared SAM2 model). ~2GB GPU."""
    global _PREDICTOR
    with _LOCK:
        if _PREDICTOR is not None:
            return _PREDICTOR

        import torch
        from sam2.sam2_image_predictor import SAM2ImagePredictor

        device = settings.device
        log.info("loading SAM2 (%s) on %s", settings.sam2_checkpoint, device)

        predictor = SAM2ImagePredictor.from_pretrained(
            settings.sam2_checkpoint,
            device=device,
            cache_dir=str(settings.hf_cache),
        )
        _PREDICTOR = predictor
        if device == "cuda":
            torch.cuda.empty_cache()
        return predictor


def _build_auto(
    points_per_side: int,
    pred_iou_thresh: float,
    stability_score_thresh: float,
    min_mask_region_area: int,
    crop_n_layers: int = 0,
):
    """Build a per-call SAM2AutomaticMaskGenerator sharing the cached model.

    crop_n_layers>0 re-runs the grid on image sub-crops, dramatically improving
    recall on small / fine regions at a multiplicative compute cost. 0 keeps the
    original single-pass behaviour (the default for every existing caller).
    """
    from sam2.automatic_mask_generator import SAM2AutomaticMaskGenerator

    predictor = _load_sam2()
    return SAM2AutomaticMaskGenerator(
        predictor.model,
        points_per_side=points_per_side,
        pred_iou_thresh=pred_iou_thresh,
        stability_score_thresh=stability_score_thresh,
        min_mask_region_area=min_mask_region_area,
        crop_n_layers=crop_n_layers,
    )


def run_auto(
    image_rgb: np.ndarray,
    max_masks: int = 50,
    points_per_side: int = 24,
    pred_iou_thresh: float = 0.7,
    stability_score_thresh: float = 0.85,
    min_mask_region_area: int = 200,
    crop_n_layers: int = 0,
) -> list[AutoMask]:
    """Exhaustive multi-ID segmentation. Returns top-`max_masks` by area."""
    import torch
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    auto = _build_auto(
        points_per_side=points_per_side,
        pred_iou_thresh=pred_iou_thresh,
        stability_score_thresh=stability_score_thresh,
        min_mask_region_area=min_mask_region_area,
        crop_n_layers=crop_n_layers,
    )
    raw = auto.generate(image_rgb)
    raw.sort(key=lambda r: -r["area"])
    out: list[AutoMask] = []
    for i, r in enumerate(raw[:max_masks], start=1):
        x, y, w, h = (int(v) for v in r["bbox"])
        out.append(
            AutoMask(
                id=i,
                mask=r["segmentation"].astype(bool),
                area=int(r["area"]),
                bbox=(x, y, w, h),
                predicted_iou=float(r["predicted_iou"]),
                stability_score=float(r["stability_score"]),
            )
        )
    return out


def run_prompted(
    image_rgb: np.ndarray,
    points: list[tuple[float, float]] | None = None,
    point_labels: list[int] | None = None,
    box: tuple[float, float, float, float] | None = None,
    multimask: bool = True,
) -> dict[str, Any]:
    """Run SAM with point/box prompts. Returns up to 3 candidate masks with scores."""
    predictor = _load_sam2()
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


def is_loaded() -> bool:
    """True if SAM 2 weights are resident in GPU memory. Used by handlers to
    decide whether to emit a "loading model" progress stage before run_*()."""
    return _PREDICTOR is not None


def warmup() -> None:
    """Force-load weights at startup."""
    _load_sam2()
