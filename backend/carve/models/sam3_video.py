"""SAM 3 video tracker — concept-embedding based mask propagation.

Drop-in alternative to `sam2_video.propagate_masks`. Where SAM 2's video
predictor relies on a spatial memory bank (good for short clips, weak on
occlusion + multi-instance scenes), SAM 3's tracker conditions on a concept
embedding extracted from the seed mask. That embedding survives occlusion
and disambiguates similar-looking distractors (the "two people in matching
outfits" case the SAM 2 memory bank gets wrong).

Architectural note: we instantiate the *full* `Sam3VideoInferenceWithInstance
Interactivity` model (which loads the official SAM 3 checkpoint into both
the detector head and the tracker head), then drive only the `.tracker`
sub-module — which is a `Sam3TrackerPredictor` exposing the same
`init_state / add_new_mask / propagate_in_video` shape as SAM 2's video
predictor. We can't use `build_tracker()` standalone — it returns an
unloaded module.
"""
from __future__ import annotations

import logging
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from carve.config import settings

log = logging.getLogger("carve.models.sam3_video")

_LOCK = threading.Lock()
_VIDEO_MODEL = None  # Sam3VideoInferenceWithInstanceInteractivity (lazy)


def _load_video_model() -> Any:
    """Import + load SAM 3 video tracker. ~4 GB GPU."""
    global _VIDEO_MODEL
    with _LOCK:
        if _VIDEO_MODEL is not None:
            return _VIDEO_MODEL
        import torch
        from sam3.model_builder import build_sam3_video_model

        log.info("loading SAM 3 video model on %s", settings.device)
        model = build_sam3_video_model(
            load_from_HF=True,
            apply_temporal_disambiguation=True,
            device=settings.device,
        )
        model.eval()
        # The tracker is built with backbone=None — canonical video-inference
        # populates cached_features from the detector. Since we drive only
        # the tracker (mask-seed path), we lend it the detector backbone so
        # add_new_mask + propagate can lazy-compute features themselves.
        if model.tracker.backbone is None:
            model.tracker.backbone = model.detector.backbone
        _VIDEO_MODEL = model
        if settings.device == "cuda":
            torch.cuda.empty_cache()
        return model


def propagate_masks(
    frame_paths: list[Path],
    keyframes: dict[int, np.ndarray],
    progress: "callable | None" = None,
) -> dict[int, np.ndarray]:
    """Propagate masks across a frame sequence using SAM 3's tracker.

    Same signature as `sam2_video.propagate_masks` so the handler can
    dispatch between engines transparently.
    """
    import torch

    if not frame_paths:
        raise ValueError("propagate_masks needs at least one frame")
    if not keyframes:
        raise ValueError("propagate_masks needs at least one keyframe")

    model = _load_video_model()
    tracker = model.tracker

    if progress:
        progress(0.05, "staging frames")

    # Uniform-dim staging — see sam2_video.propagate_masks for rationale.
    pad = max(4, len(str(len(frame_paths) - 1)))
    sample_idx = min(keyframes.keys()) if keyframes else 0
    with Image.open(frame_paths[sample_idx]) as im_ref:
        target_size = im_ref.size  # (W, H)

    needs_resize = False
    sizes: list[tuple[int, int]] = []
    for src in frame_paths:
        with Image.open(src) as im:
            sizes.append(im.size)
        if sizes[-1] != target_size:
            needs_resize = True
    if needs_resize:
        log.warning(
            "sam3 propagate: %d/%d frames don't match reference %sx%s; resizing",
            sum(1 for s in sizes if s != target_size),
            len(sizes),
            target_size[0],
            target_size[1],
        )

    with tempfile.TemporaryDirectory(prefix="carve-propagate-sam3-") as tmp_str:
        tmp = Path(tmp_str)
        for i, src in enumerate(frame_paths):
            dst = tmp / f"{i:0{pad}d}.jpg"
            mismatched = sizes[i] != target_size
            if src.suffix.lower() in {".jpg", ".jpeg"} and not mismatched:
                try:
                    dst.symlink_to(src.resolve())
                except OSError:
                    shutil.copy2(src, dst)
            else:
                with Image.open(src) as im:
                    rgb = im.convert("RGB")
                    if rgb.size != target_size:
                        rgb = rgb.resize(target_size, Image.Resampling.LANCZOS)
                    rgb.save(dst, "JPEG", quality=92)

        if progress:
            progress(0.15, "initializing video state")
        state = tracker.init_state(video_path=str(tmp))

        if progress:
            progress(0.25, "seeding keyframes")
        target_w, target_h = target_size
        sorted_kfs = sorted(keyframes.keys())
        for frame_idx in sorted_kfs:
            mask = keyframes[frame_idx]
            if frame_idx < 0 or frame_idx >= len(frame_paths):
                raise ValueError(
                    f"keyframe index {frame_idx} out of range 0..{len(frame_paths) - 1}"
                )
            if mask.shape[:2] != (target_h, target_w):
                import cv2
                mask_uint8 = (mask if mask.dtype == np.uint8 else
                              (mask.astype(np.uint8) * 255 if mask.dtype == np.bool_ else
                               mask.astype(np.uint8)))
                mask_uint8 = cv2.resize(
                    mask_uint8, (target_w, target_h), interpolation=cv2.INTER_NEAREST
                )
                mask = mask_uint8
            bool_mask = (mask > 127) if mask.dtype != np.bool_ else mask
            mask_t = torch.from_numpy(bool_mask.astype(np.bool_))
            tracker.add_new_mask(
                inference_state=state,
                frame_idx=int(frame_idx),
                obj_id=0,
                mask=mask_t,
            )

        # Consolidate temp outputs from add_new_mask into the cond_frame
        # outputs before propagating. Without this, propagate_in_video errors
        # with "No points are provided" — its check is on the consolidated
        # output dict, not the per-object temp dict.
        tracker.propagate_in_video_preflight(state, run_mem_encoder=True)

        if progress:
            progress(0.35, "propagating")

        out: dict[int, np.ndarray] = {}
        # SAM 3 tracker outputs are continuous "mask scores"; downstream we
        # binarise at >0.0 (matches SAM 3's internal threshold). Identity
        # filter mirrors sam2_video for robustness against distractors.
        N = len(frame_paths)
        earliest = sorted_kfs[0]

        def _harvest(
            frame_idx: int,
            video_res_masks: Any,
            prev_mask: np.ndarray | None,
        ) -> np.ndarray | None:
            try:
                # video_res_masks shape: (num_objs, 1, H, W) or (1, 1, H, W)
                m = video_res_masks[0]
                if hasattr(m, "detach"):
                    m = m.detach().float().cpu().numpy()
            except Exception as e:  # noqa: BLE001
                log.warning("sam3 frame %s: tensor harvest failed (%s)", frame_idx, e)
                return None
            m = np.asarray(m)
            original_shape = m.shape
            while m.ndim > 2 and m.shape[0] == 1:
                m = m[0]
            while m.ndim > 2 and m.shape[-1] == 1:
                m = m[..., 0]
            if m.ndim != 2 or min(m.shape) < 8:
                log.warning(
                    "sam3 frame %s: degenerate mask shape %s (after squeeze %s)",
                    frame_idx, original_shape, m.shape,
                )
                return None
            binary = (m > 0.0).astype(np.uint8) * 255

            # Identity-preservation: drop CCs not overlapping the previous
            # frame's mask (dilated). Keyframe is the anchor; trust it as-is.
            if prev_mask is not None and binary.any() and prev_mask.any():
                import cv2
                kernel = np.ones((15, 15), np.uint8)
                prev_dilated = cv2.dilate(prev_mask, kernel)
                num, labels = cv2.connectedComponents(binary)
                if num > 1:
                    kept = np.zeros_like(binary)
                    for lab in range(1, num):
                        comp = labels == lab
                        if (comp & (prev_dilated > 0)).any():
                            kept[comp] = 255
                    if kept.any():
                        binary = kept
            return binary

        # Forward pass.
        prev_mask: np.ndarray | None = None
        seen = 0
        for frame_idx, _obj_ids, _low, video_res_masks, _scores in tracker.propagate_in_video(
            inference_state=state,
            start_frame_idx=earliest,
            max_frame_num_to_track=N - 1,
            reverse=False,
            tqdm_disable=True,
        ):
            result = _harvest(int(frame_idx), video_res_masks, prev_mask)
            if result is not None:
                out[int(frame_idx)] = result
                prev_mask = result
            seen += 1
            if progress and seen % 4 == 0:
                progress(0.35 + 0.30 * (seen / max(1, N)), f"forward {seen}/{N}")

        # Backward pass from earliest keyframe.
        seen_b = 0
        prev_mask = None
        if earliest > 0:
            for frame_idx, _obj_ids, _low, video_res_masks, _scores in tracker.propagate_in_video(
                inference_state=state,
                start_frame_idx=earliest,
                max_frame_num_to_track=N - 1,
                reverse=True,
                tqdm_disable=True,
            ):
                fi = int(frame_idx)
                if fi in out:
                    prev_mask = out[fi]
                    continue
                result = _harvest(fi, video_res_masks, prev_mask)
                if result is not None:
                    out[fi] = result
                    prev_mask = result
                seen_b += 1
                if progress and seen_b % 4 == 0:
                    progress(0.65 + 0.30 * (seen_b / max(1, N)), f"backward {seen_b}")

        if progress:
            progress(1.0, "done")
        return out


def is_loaded() -> bool:
    return _VIDEO_MODEL is not None


def warmup() -> None:
    _load_video_model()
