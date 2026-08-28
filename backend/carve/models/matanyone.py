"""MatAnyone 2 — temporally-stable video matting.

Memory-propagation video matter: takes a frame sequence + a single seed mask
on the first frame and emits a temporally-consistent alpha matte for every
frame. Different shape from `vitmatte` / `pymatting` (which are single-frame
trimap-driven) — MatAnyone owns the propagation itself, so a separate SAM 2
video propagate step is unnecessary when this engine is used.

Wired as the `matte_video` job kind and exposed through `_RefineRequest.engine
= "matanyone"` so artists can opt in per-sequence without disturbing the
existing matte pipeline.

The package lives at /data/carve/external/matanyone2 (not pip-installed —
its pyproject pins huggingface_hub==0.36.2 which would downgrade carve's
1.14.0 and break SAM 3 loading). We add it to sys.path on demand.

Weights: PeiqingYang/MatAnyone2 on HuggingFace, plus resnet18/50 backbones
pulled from pytorch hub on first load. License: NTU S-Lab License 1.0 —
research / non-commercial. Same posture as ViTMatte today.
"""
from __future__ import annotations

import logging
import os
import shutil
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

import numpy as np

log = logging.getLogger("carve.models.matanyone")

_MATANYONE_PKG = Path("/data/carve/external/matanyone2")
if _MATANYONE_PKG.exists() and str(_MATANYONE_PKG) not in sys.path:
    sys.path.insert(0, str(_MATANYONE_PKG))

_LOCK = threading.Lock()
_MODEL = None  # the MatAnyone2 nn.Module (loaded on cuda, eval)
_CFG = None  # OmegaConf DictConfig — passed into InferenceCore per-run


def is_loaded() -> bool:
    return _MODEL is not None


def _load() -> tuple[Any, Any]:
    global _MODEL, _CFG
    with _LOCK:
        if _MODEL is not None:
            return _MODEL, _CFG

        import torch

        # Import inside the lock so the sys.path insert above is in effect.
        from matanyone2.model.matanyone2 import MatAnyone2  # type: ignore

        log.info("loading MatAnyone 2 weights from HuggingFace …")
        model = MatAnyone2.from_pretrained("PeiqingYang/MatAnyone2")
        device = "cuda" if torch.cuda.is_available() else "cpu"
        model.to(device).eval()
        _MODEL = model
        _CFG = model.cfg
        log.info("MatAnyone 2 ready on %s", device)
        return _MODEL, _CFG


def warmup() -> None:
    """Force-load weights. Called from api.main lifespan when
    CARVE_PRELOAD includes 'matanyone'."""
    _load()


def run_matte_sequence(
    frame_paths: list[Path],
    seed_mask: np.ndarray,
    *,
    n_warmup: int = 10,
    r_erode: int = 10,
    r_dilate: int = 10,
    max_size: int = -1,
    progress: Any = None,
) -> dict[int, np.ndarray]:
    """Run MatAnyone over a frame sequence using a single seed mask.

    Args:
        frame_paths: ordered list of plate paths (frame 0 .. N-1).
        seed_mask: uint8 (H, W) mask aligned with frame_paths[0]. Hard binary
            or soft alpha — MatAnyone applies its own erosion/dilation.
        n_warmup: extra "first frame" repeats fed to the memory module; the
            MatAnyone authors use 10 by default. Lower for short clips.
        r_erode/r_dilate: pre-processing for the seed mask. Defaults match
            the reference inference script.
        max_size: longest-side cap for processing resolution. -1 = original.
        progress: optional callback `(fraction: float, stage: str)` called
            during the propagation loop.

    Returns:
        dict mapping frame index → uint8 (H, W) alpha matte at the original
        resolution. Always returns one entry per input frame.
    """
    if not frame_paths:
        raise ValueError("matanyone needs at least one frame_path")
    if seed_mask is None or seed_mask.size == 0:
        raise ValueError("matanyone needs a non-empty seed_mask")

    model, _cfg = _load()

    import imageio.v2 as imageio
    import torch
    from PIL import Image
    from matanyone2.inference.inference_core import InferenceCore  # type: ignore

    # MatAnyone's process_video reads from a directory of frames. We stage
    # the carve plate files into a temp dir under sequence-style names so
    # read_frame_from_videos can pick them up in order.
    with tempfile.TemporaryDirectory(prefix="carve-matanyone-") as tmpdir:
        td = Path(tmpdir)
        frames_dir = td / "frames"
        frames_dir.mkdir()
        pad = max(4, len(str(len(frame_paths) - 1)))
        for i, fp in enumerate(frame_paths):
            # Copy as JPEG to keep the temp dir compact; imageio reads what
            # MatAnyone calls — PNG/JPEG both fine. Use a symlink when same
            # filesystem to avoid the copy cost on long sequences.
            link_path = frames_dir / f"frame_{i:0{pad}d}.png"
            try:
                os.symlink(fp, link_path)
            except OSError:
                shutil.copyfile(fp, link_path)

        seed_path = td / "seed_mask.png"
        Image.fromarray(seed_mask.astype(np.uint8)).save(seed_path)

        out_dir = td / "out"
        out_dir.mkdir()

        processor = InferenceCore(model, cfg=model.cfg)

        if progress is not None:
            progress(0.05, f"matanyone: warming on first frame ({n_warmup} reps)")

        # Run the official entry point. save_image=True dumps per-frame
        # alpha PNGs we can pick up by index. We discard the foreground +
        # video outputs.
        with torch.inference_mode():
            processor.process_video(
                input_path=str(frames_dir),
                mask_path=str(seed_path),
                output_path=str(out_dir),
                n_warmup=n_warmup,
                r_erode=r_erode,
                r_dilate=r_dilate,
                save_image=True,
                max_size=max_size,
            )

        # process_video creates `{out_dir}/{video_name}/pha/*.png`. video_name
        # is the basename of frames_dir.
        pha_dir = out_dir / frames_dir.name / "pha"
        if not pha_dir.exists():
            raise RuntimeError(
                f"matanyone did not produce {pha_dir} — output_path layout changed?"
            )

        if progress is not None:
            progress(0.92, "matanyone: reading per-frame alpha")

        pha_files = sorted(pha_dir.glob("*.png"))
        # MatAnyone emits the warmup frames first; skip them. The remaining
        # outputs are 1:1 with frame_paths.
        if len(pha_files) < len(frame_paths):
            raise RuntimeError(
                f"matanyone produced {len(pha_files)} frames, expected ≥ "
                f"{len(frame_paths) + n_warmup} (incl. warmup)"
            )
        keep = pha_files[-len(frame_paths):]

        # Resample alpha back to original plate dims when MatAnyone ran at
        # a reduced resolution. ViTMatte does the same trick (bilinear upsample
        # of a smooth alpha band) and it composites cleanly.
        with Image.open(frame_paths[0]) as plate_img:
            orig_w, orig_h = plate_img.size

        out: dict[int, np.ndarray] = {}
        for i, p in enumerate(keep):
            arr = np.array(Image.open(p).convert("L"), dtype=np.uint8)
            if arr.shape != (orig_h, orig_w):
                arr = np.array(
                    Image.fromarray(arr).resize((orig_w, orig_h), Image.Resampling.BILINEAR),
                    dtype=np.uint8,
                )
            out[i] = arr

        return out
