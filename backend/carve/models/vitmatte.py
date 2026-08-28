from __future__ import annotations

import logging
import os
import threading

import numpy as np

from carve.config import settings

log = logging.getLogger("carve.models.vitmatte")

_LOCK = threading.Lock()
_MODEL = None
_PROCESSOR = None

# ViTMatte processes the plate in one shot and runs out of VRAM on >~8 MP
# at fp16. Cap the working resolution and upsample the alpha back to the
# original size with bilinear interpolation — that's the standard production
# trick (the alpha band is smooth, upsampling looks clean).
DEFAULT_MAX_LONGEST_SIDE = int(os.environ.get("CARVE_VITMATTE_MAX_SIDE", "2048"))


def _load_vitmatte():
    global _MODEL, _PROCESSOR
    with _LOCK:
        if _MODEL is not None:
            return _PROCESSOR, _MODEL

        import torch
        from transformers import VitMatteForImageMatting, VitMatteImageProcessor

        device = settings.device
        log.info("loading ViTMatte (%s) on %s", settings.vitmatte_checkpoint, device)

        proc = VitMatteImageProcessor.from_pretrained(
            settings.vitmatte_checkpoint, cache_dir=str(settings.hf_cache)
        )
        model = VitMatteForImageMatting.from_pretrained(
            settings.vitmatte_checkpoint,
            cache_dir=str(settings.hf_cache),
            torch_dtype=torch.float16 if device == "cuda" else torch.float32,
        ).to(device)
        model.eval()
        _PROCESSOR = proc
        _MODEL = model
        return proc, model


def _resize_to_max(arr: np.ndarray, max_side: int, *, is_trimap: bool):
    import cv2

    h, w = arr.shape[:2]
    longest = max(h, w)
    if longest <= max_side:
        return arr, (h, w)
    scale = max_side / float(longest)
    new_w = round(w * scale)
    new_h = round(h * scale)
    if is_trimap:
        # Nearest-neighbour keeps the {0, 128, 255} levels exact. Linear
        # would introduce in-between gray values that confuse ViTMatte.
        resized = cv2.resize(arr, (new_w, new_h), interpolation=cv2.INTER_NEAREST)
    else:
        resized = cv2.resize(arr, (new_w, new_h), interpolation=cv2.INTER_AREA)
    return resized, (h, w)


def _run_matte_at_size(image_rgb: np.ndarray, trimap: np.ndarray) -> np.ndarray:
    """Single inference pass without resizing. Caller is responsible for sizing."""
    import torch

    proc, model = _load_vitmatte()
    if trimap.dtype != np.uint8:
        trimap = trimap.astype(np.uint8)

    inputs = proc(images=image_rgb, trimaps=trimap, return_tensors="pt")
    inputs = {
        k: v.to(model.device, dtype=model.dtype if v.dtype.is_floating_point else v.dtype)
        for k, v in inputs.items()
    }

    with torch.no_grad():
        out = model(**inputs)

    alpha = out.alphas[0, 0].float().cpu().numpy()
    h, w = image_rgb.shape[:2]
    if alpha.shape != (h, w):
        import cv2
        alpha = cv2.resize(alpha, (w, h), interpolation=cv2.INTER_LINEAR)
    return np.clip(alpha, 0.0, 1.0).astype(np.float32)


def run_matte(
    image_rgb: np.ndarray,
    trimap: np.ndarray,
    max_side: int = DEFAULT_MAX_LONGEST_SIDE,
) -> np.ndarray:
    """Run ViTMatte and return a float32 alpha at the input's original (H, W).

    Plates larger than `max_side` on the longest edge are downsampled before
    inference (area-resize for RGB, nearest for trimap) and the alpha is
    bilinear-upsampled back to original. This caps VRAM use; ViTMatte's
    alpha is smooth on the unknown band so the upsample reads clean.
    """
    import cv2
    import torch

    # Free SAM/cached allocations before this potentially-huge forward pass.
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    work_img, (orig_h, orig_w) = _resize_to_max(image_rgb, max_side, is_trimap=False)
    work_tri, _ = _resize_to_max(trimap, max_side, is_trimap=True)
    if work_img.shape[:2] != work_tri.shape[:2]:
        # Resizing each independently can drift by 1px due to integer rounding;
        # snap trimap to the image's shape with nearest.
        work_tri = cv2.resize(
            work_tri,
            (work_img.shape[1], work_img.shape[0]),
            interpolation=cv2.INTER_NEAREST,
        )
    if work_img.shape[:2] != (orig_h, orig_w):
        log.info(
            "ViTMatte: downsampling %sx%s -> %sx%s for inference",
            orig_w, orig_h, work_img.shape[1], work_img.shape[0],
        )

    try:
        alpha_small = _run_matte_at_size(work_img, work_tri)
    except torch.cuda.OutOfMemoryError:
        # Fallback: halve and retry. Rarely needed once max_side is in play.
        torch.cuda.empty_cache()
        half_side = max(512, max_side // 2)
        log.warning("ViTMatte OOM at side=%s, retrying at side=%s", max_side, half_side)
        work_img2, _ = _resize_to_max(image_rgb, half_side, is_trimap=False)
        work_tri2, _ = _resize_to_max(trimap, half_side, is_trimap=True)
        if work_img2.shape[:2] != work_tri2.shape[:2]:
            work_tri2 = cv2.resize(
                work_tri2,
                (work_img2.shape[1], work_img2.shape[0]),
                interpolation=cv2.INTER_NEAREST,
            )
        alpha_small = _run_matte_at_size(work_img2, work_tri2)

    if alpha_small.shape == (orig_h, orig_w):
        return alpha_small
    return cv2.resize(alpha_small, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR)


def is_loaded() -> bool:
    return _MODEL is not None and _PROCESSOR is not None


def warmup() -> None:
    _load_vitmatte()
