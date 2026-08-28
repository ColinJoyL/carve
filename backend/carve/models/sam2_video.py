"""SAM 2 video predictor for sparse-keyframe mask propagation.

The image predictor in `sam.py` handles single-frame work. For sequences we
want to paint a mask on a handful of frames and let SAM 2 propagate that
mask across the whole timeline using its memory bank. This module wraps
that flow.

Why the SAM 2 video predictor needs a frame *directory*: under the hood it
extracts JPEGs and indexes them by integer index, then maintains per-frame
visual features in a memory bank. We materialise the sequence's plates as
zero-padded JPEGs in a temp dir before calling it.

Loaded lazily — the module weights are ~2 GB and we don't want them
resident unless the user actually triggers a propagation job.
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

log = logging.getLogger("carve.models.sam2_video")

_LOCK = threading.Lock()
_VIDEO_PREDICTOR = None  # SAM2VideoPredictor (lazy)


def _load_video_predictor() -> Any:
    """Import + load SAM2VideoPredictor. ~2 GB GPU."""
    global _VIDEO_PREDICTOR
    with _LOCK:
        if _VIDEO_PREDICTOR is not None:
            return _VIDEO_PREDICTOR
        import torch
        from sam2.sam2_video_predictor import SAM2VideoPredictor

        log.info("loading SAM2VideoPredictor (%s) on %s", settings.sam2_checkpoint, settings.device)
        predictor = SAM2VideoPredictor.from_pretrained(
            settings.sam2_checkpoint,
            device=settings.device,
            cache_dir=str(settings.hf_cache),
        )
        _VIDEO_PREDICTOR = predictor
        if settings.device == "cuda":
            torch.cuda.empty_cache()
        return predictor


def propagate_masks(
    frame_paths: list[Path],
    keyframes: dict[int, np.ndarray],
    progress: "callable | None" = None,
) -> dict[int, np.ndarray]:
    """Propagate masks across a frame sequence.

    Args:
        frame_paths: ordered list of plate file paths, one per frame.
        keyframes: {frame_index → binary mask ndarray}. Indices are positions
            into frame_paths, not absolute frame numbers.
        progress: optional callable(fraction in 0..1, stage str) for UI.

    Returns:
        {frame_index → alpha mask uint8 [0..255]} for every frame in the
        sequence, including the keyframes.
    """
    if not frame_paths:
        raise ValueError("propagate_masks needs at least one frame")
    if not keyframes:
        raise ValueError("propagate_masks needs at least one keyframe")

    predictor = _load_video_predictor()
    if progress:
        progress(0.05, "staging frames")

    # SAM 2's video predictor expects every frame to share the same dimensions
    # — init_state stacks them into a single tensor. Sequences uploaded as
    # individual files can legitimately mix dimensions (different shots, an
    # ingest mistake, mixed source resolutions). Inspect all frames first;
    # if any disagree, resize every frame to the dimensions of the first
    # keyframe so SAM 2 sees a consistent grid. The resize is letterbox-
    # free contain since SAM 2 wants uniform tensors, not "preserve aspect".
    pad = max(4, len(str(len(frame_paths) - 1)))
    # Pick the reference size from the first keyframe — that's the frame the
    # artist trusts. Falls back to the first frame.
    sample_idx = min(keyframes.keys()) if keyframes else 0
    with Image.open(frame_paths[sample_idx]) as im_ref:
        target_size = im_ref.size  # (W, H)

    # Pre-scan for dimension mismatches so we only pay PIL decodes when we
    # actually need to resize. On a uniform sequence this is N stat reads.
    needs_resize = False
    sizes: list[tuple[int, int]] = []
    for src in frame_paths:
        with Image.open(src) as im:
            sizes.append(im.size)
        if sizes[-1] != target_size:
            needs_resize = True
    if needs_resize:
        log.warning(
            "propagate: %d/%d frames don't match reference %sx%s; resizing",
            sum(1 for s in sizes if s != target_size),
            len(sizes),
            target_size[0],
            target_size[1],
        )

    with tempfile.TemporaryDirectory(prefix="carve-propagate-") as tmp_str:
        tmp = Path(tmp_str)
        for i, src in enumerate(frame_paths):
            dst = tmp / f"{i:0{pad}d}.jpg"
            mismatched = sizes[i] != target_size
            if src.suffix.lower() in {".jpg", ".jpeg"} and not mismatched:
                # Uniform JPEG fast path: symlink, no decode.
                try:
                    dst.symlink_to(src.resolve())
                except OSError:
                    shutil.copy2(src, dst)
            else:
                # Either format mismatch or dim mismatch — re-encode at the
                # target size. SAM 2 downsamples internally so 92% JPEG is
                # plenty of fidelity.
                with Image.open(src) as im:
                    rgb = im.convert("RGB")
                    if rgb.size != target_size:
                        rgb = rgb.resize(target_size, Image.Resampling.LANCZOS)
                    rgb.save(dst, "JPEG", quality=92)
        if progress:
            progress(0.15, "initializing video state")

        state = predictor.init_state(video_path=str(tmp))

        if progress:
            progress(0.25, "seeding keyframes")
        # Object id 0 — single-object propagation. add_new_mask returns the
        # mask logits for the current frame, which we discard since we only
        # care about the full propagation pass. Sort by frame_idx — SAM 2's
        # memory bank expects keyframes added in increasing order, and dict
        # iteration order is insertion order from the caller which may be
        # arbitrary.
        target_w, target_h = target_size
        for frame_idx in sorted(keyframes.keys()):
            mask = keyframes[frame_idx]
            if frame_idx < 0 or frame_idx >= len(frame_paths):
                raise ValueError(
                    f"keyframe index {frame_idx} out of range 0..{len(frame_paths) - 1}"
                )
            # Resize the keyframe mask to the uniform target_size we forced
            # all frames into above. Without this, a keyframe mask carrying
            # the plate's *original* dims wouldn't match the video state's
            # tensor and SAM 2 would either error or silently corrupt.
            if mask.shape[:2] != (target_h, target_w):
                import cv2
                mask_uint8 = (mask if mask.dtype == np.uint8 else
                              (mask.astype(np.uint8) * 255 if mask.dtype == np.bool_ else
                               mask.astype(np.uint8)))
                mask_uint8 = cv2.resize(
                    mask_uint8, (target_w, target_h), interpolation=cv2.INTER_NEAREST
                )
                mask = mask_uint8
            bool_mask = (mask > 127).astype(np.bool_) if mask.dtype != np.bool_ else mask
            predictor.add_new_mask(
                inference_state=state,
                frame_idx=int(frame_idx),
                obj_id=0,
                mask=bool_mask,
            )

        if progress:
            progress(0.35, "propagating")

        # SAM 2 propagates forward from the earliest keyframe and backward
        # from the latest. The library does both passes when you call
        # propagate_in_video twice with reverse=True, but the default call
        # already handles forward. Run both for full coverage of frames
        # before the first keyframe and after the last.
        out: dict[int, np.ndarray] = {}

        # Threshold for binarising SAM 2's per-pixel logits. The historical
        # choice (logit > 0 ≡ prob > 0.5) was too harsh under partial occlusion
        # — when half the subject is hidden, per-pixel confidence drops below
        # 0.5 across the whole mask and the frame goes blank. logit > -0.4
        # (prob ≈ 0.4) keeps the visible portion of a partially-occluded
        # subject instead of collapsing to empty. False-positive blobs from
        # the looser threshold are filtered downstream by the prev-overlap
        # connected-component check.
        LOGIT_THRESH = -0.4

        def _harvest(
            frame_idx: int,
            mask_logits: Any,
            prev_mask: np.ndarray | None,
        ) -> np.ndarray | None:
            # logits → binary mask. SAM 2 has changed shape conventions across
            # releases — observed in the wild:
            #   • (num_objs, H, W)
            #   • (num_objs, 1, H, W)        ← current SAM 2.1
            #   • (num_objs, 1, 1, H, W)     ← occasional with newer hf builds
            # Strip the obj dim with [0], then squeeze any remaining length-1
            # axes until we hit a true (H, W). If the result is degenerate
            # (1D, or H or W < 8 px), drop the frame and let the handler emit
            # a zero mask instead — better than crashing the whole job inside
            # save_mask_png's PIL.Image.fromarray call.
            try:
                import torch
                m = mask_logits[0]
                if isinstance(m, torch.Tensor):
                    m = m.detach().cpu().numpy()
            except Exception as e:  # noqa: BLE001
                log.warning("propagate frame %s: tensor harvest failed (%s)", frame_idx, e)
                return None
            m = np.asarray(m)
            original_shape = m.shape
            while m.ndim > 2 and m.shape[0] == 1:
                m = m[0]
            while m.ndim > 2 and m.shape[-1] == 1:
                m = m[..., 0]
            if m.ndim != 2 or min(m.shape) < 8:
                log.warning(
                    "propagate frame %s: degenerate mask shape %s (after squeeze %s) — falling back to zero",
                    frame_idx, original_shape, m.shape,
                )
                return None
            binary = (m > LOGIT_THRESH).astype(np.uint8) * 255

            # Identity-preservation filter: SAM 2 sometimes latches onto a
            # similar-looking distractor (another person, a static prop) when
            # the tracked subject is briefly occluded. Restrict each frame's
            # output to connected components that overlap the previous frame's
            # mask (dilated to absorb small inter-frame motion). The very
            # first frame of a pass has no prev_mask — accept it as-is; the
            # keyframe is the anchor and we trust SAM 2 there.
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
                    # Only adopt the filter if at least one component survived.
                    # If everything was rejected, fall back to the unfiltered
                    # mask — better to emit a noisy mask than a blank one and
                    # let the user re-keyframe.
                    if kept.any():
                        binary = kept
            return binary

        # Forward pass: from earliest keyframe to end.
        total_frames = len(frame_paths)
        seen = 0
        prev_mask: np.ndarray | None = None
        for frame_idx, _obj_ids, mask_logits in predictor.propagate_in_video(state):
            result = _harvest(frame_idx, mask_logits, prev_mask)
            if result is not None:
                out[int(frame_idx)] = result
                prev_mask = result
            seen += 1
            if progress and seen % 4 == 0:
                progress(0.35 + 0.30 * (seen / max(1, total_frames)), f"forward {seen}/{total_frames}")

        # Backward pass: covers any frames before the earliest keyframe.
        seen_b = 0
        prev_mask = None
        for frame_idx, _obj_ids, mask_logits in predictor.propagate_in_video(state, reverse=True):
            if int(frame_idx) in out:
                # Already filled by forward pass; don't overwrite (forward
                # tends to be the more authoritative direction). Keep the
                # forward result as our prev anchor though, so the next
                # backward frame's overlap check is well-conditioned.
                prev_mask = out[int(frame_idx)]
                continue
            result = _harvest(frame_idx, mask_logits, prev_mask)
            if result is not None:
                out[int(frame_idx)] = result
                prev_mask = result
            seen_b += 1
            if progress and seen_b % 4 == 0:
                progress(0.65 + 0.30 * (seen_b / max(1, total_frames)), f"backward {seen_b}")

        if progress:
            progress(1.0, "done")
        return out


def is_loaded() -> bool:
    return _VIDEO_PREDICTOR is not None


def warmup() -> None:
    """Force-load weights so the first propagate call is fast."""
    _load_video_predictor()
