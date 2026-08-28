"""BiRefNet (Bilateral Reference Net) trimap-free matting.

Takes RGB only and predicts a full alpha for "the subject" by semantic
understanding. No SAM mask, no trimap, no edge thickness control. Pairs with
the artist-controlled SAM+pymatting engine as an opt-in "auto matte" mode.

Weights: ZhengPeng7/BiRefNet_HR-matting — MIT licensed, clean for commercial.
"""
from __future__ import annotations

import logging
import os
import threading

import numpy as np

from carve.config import settings

log = logging.getLogger("carve.models.birefnet")

_LOCK = threading.Lock()
_MODEL = None
_TRANSFORM = None

# BiRefNet is heavy (~221M params at fp16). Same downsample cap as the others.
DEFAULT_MAX_LONGEST_SIDE = int(os.environ.get("CARVE_BIREFNET_MAX_SIDE", "1024"))

# Default checkpoint — env-tunable for swap-ability
_CHECKPOINT = os.environ.get("CARVE_BIREFNET_CHECKPOINT", "ZhengPeng7/BiRefNet_HR-matting")


def _load_birefnet():
    global _MODEL, _TRANSFORM
    with _LOCK:
        if _MODEL is not None:
            return _TRANSFORM, _MODEL

        import torch
        from transformers import AutoModelForImageSegmentation

        device = settings.device
        log.info("loading BiRefNet (%s) on %s", _CHECKPOINT, device)

        model = AutoModelForImageSegmentation.from_pretrained(
            _CHECKPOINT,
            trust_remote_code=True,
            cache_dir=str(settings.hf_cache),
        )
        model = model.to(device).to(torch.float16) if device == "cuda" else model.to(device)
        model.eval()

        # BiRefNet expects 1024x1024 input, normalized.
        from torchvision import transforms
        transform = transforms.Compose([
            transforms.Resize((1024, 1024)),
            transforms.ToTensor(),
            transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
        ])
        _MODEL = model
        _TRANSFORM = transform
        return transform, model


def run_matte_plate(
    image_rgb: np.ndarray,
    max_side: int = DEFAULT_MAX_LONGEST_SIDE,
) -> np.ndarray:
    """Predict an alpha mask for `image_rgb` (uint8 HxWx3) without any trimap
    or source mask. Returns float32 alpha in [0, 1] at the original H, W.
    """
    import cv2
    import torch
    from PIL import Image

    transform, model = _load_birefnet()

    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    orig_h, orig_w = image_rgb.shape[:2]
    if max(orig_h, orig_w) > max_side:
        scale = max_side / float(max(orig_h, orig_w))
        small = cv2.resize(
            image_rgb,
            (round(orig_w * scale), round(orig_h * scale)),
            interpolation=cv2.INTER_AREA,
        )
    else:
        small = image_rgb

    pil = Image.fromarray(small)
    tensor = transform(pil).unsqueeze(0).to(model.device)
    if model.dtype == torch.float16:
        tensor = tensor.half()

    with torch.no_grad():
        preds = model(tensor)[-1].sigmoid().cpu()

    # preds is (1, 1, 1024, 1024). Resize to orig.
    alpha_low = preds.squeeze().float().numpy()
    alpha = cv2.resize(alpha_low, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR)
    return np.clip(alpha, 0.0, 1.0).astype(np.float32)


def is_loaded() -> bool:
    return _MODEL is not None


def warmup() -> None:
    _load_birefnet()
