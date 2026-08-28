"""Classical alpha matting via the `pymatting` library.

Drop-in replacement for the ViTMatte engine: same `(image_rgb, trimap) -> alpha`
contract. Uses closed-form matting (Levin 2008) under the hood — purely
numerical, CPU-bound, no neural weights, no dataset license chain. Apache-2.0.

Quality is ~80-90% of ViTMatte on production plates. Hair on similarly-colored
backgrounds is the one place ViTMatte wins clearly; for everything else this
is indistinguishable in a composite.
"""
from __future__ import annotations

import logging
import os
from contextlib import contextmanager

import numpy as np

log = logging.getLogger("carve.models.pymatting")


@contextmanager
def _suppress_stderr():
    """Silence C/numba writes to stderr file descriptor 2 for the duration
    of the block. Plain `sys.stderr` redirection misses native code; we have
    to dup2 the OS-level fd."""
    saved_fd = os.dup(2)
    devnull_fd = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(devnull_fd, 2)
        yield
    finally:
        os.dup2(saved_fd, 2)
        os.close(devnull_fd)
        os.close(saved_fd)

# Same downsample cap as ViTMatte — the closed-form Laplacian's memory grows
# with H*W, so we keep the working size sane and upsample the alpha back.
DEFAULT_MAX_LONGEST_SIDE = int(os.environ.get("CARVE_PYMATTING_MAX_SIDE", "2048"))


def _resize_to_max(arr: np.ndarray, max_side: int, *, is_trimap: bool):
    import cv2

    h, w = arr.shape[:2]
    longest = max(h, w)
    if longest <= max_side:
        return arr, (h, w)
    scale = max_side / float(longest)
    new_w = round(w * scale)
    new_h = round(h * scale)
    interp = cv2.INTER_NEAREST if is_trimap else cv2.INTER_AREA
    return cv2.resize(arr, (new_w, new_h), interpolation=interp), (h, w)


def run_matte(
    image_rgb: np.ndarray,
    trimap: np.ndarray,
    max_side: int = DEFAULT_MAX_LONGEST_SIDE,
) -> np.ndarray:
    """Run closed-form matting on `image_rgb` (uint8 HxWx3) + `trimap` (uint8
    HxW, values in {0, 128, 255}). Returns float32 alpha in [0, 1] at the
    original H, W.
    """
    import cv2
    from pymatting import estimate_alpha_cf

    work_img, (orig_h, orig_w) = _resize_to_max(image_rgb, max_side, is_trimap=False)
    work_tri, _ = _resize_to_max(trimap, max_side, is_trimap=True)
    if work_img.shape[:2] != work_tri.shape[:2]:
        work_tri = cv2.resize(
            work_tri,
            (work_img.shape[1], work_img.shape[0]),
            interpolation=cv2.INTER_NEAREST,
        )

    if work_img.shape[:2] != (orig_h, orig_w):
        log.info(
            "pymatting: downsampling %sx%s -> %sx%s",
            orig_w, orig_h, work_img.shape[1], work_img.shape[0],
        )

    # pymatting's numba-jitted closed-form solver is dispatched on float64.
    # Passing float32 raises "No matching definition" at call time.
    img_f = np.ascontiguousarray(work_img.astype(np.float64) / 255.0)
    tri_f = np.ascontiguousarray(work_tri.astype(np.float64) / 255.0)
    log.info("pymatting input img dtype=%s shape=%s, trimap dtype=%s",
             img_f.dtype, img_f.shape, tri_f.dtype)

    # pymatting's incomplete-Cholesky preconditioner prints multi-line
    # PERFORMANCE WARNING blocks to stderr whenever the matrix isn't
    # positive-definite enough; the solver retries with a larger shift
    # and converges fine. Drop them from the log.
    with _suppress_stderr():
        alpha_small = estimate_alpha_cf(img_f, tri_f)
    alpha_small = np.clip(alpha_small.astype(np.float32), 0.0, 1.0)

    if alpha_small.shape == (orig_h, orig_w):
        return alpha_small
    return cv2.resize(alpha_small, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR)


def warmup() -> None:
    """Force the pymatting import + JIT path. Cheap — no weights to load."""
    # Tiny dummy run to JIT-compile any numba kernels pymatting uses internally.
    tiny_img = np.full((32, 32, 3), 128, dtype=np.uint8)
    tiny_tri = np.full((32, 32), 128, dtype=np.uint8)
    tiny_tri[:8, :8] = 255
    tiny_tri[-8:, -8:] = 0
    run_matte(tiny_img, tiny_tri, max_side=64)
