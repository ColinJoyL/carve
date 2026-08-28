from __future__ import annotations

import colorsys
from pathlib import Path

import numpy as np
from PIL import Image


def load_image_rgb(path: Path) -> np.ndarray:
    """Load any common format as uint8 RGB ndarray (H,W,3)."""
    img = Image.open(path).convert("RGB")
    return np.array(img, dtype=np.uint8)


def save_png(arr: np.ndarray, path: Path) -> None:
    if arr.dtype != np.uint8:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
    # compress_level=1 (fast) vs default 6: PNG deflate compresses uniform
    # regions of masks the same way at either level; the cost difference is
    # CPU-only. Saves ~1.5 s per auto job on a 5973×3982 overlay.
    Image.fromarray(arr).save(path, compress_level=1)


def save_mask_png(mask: np.ndarray, path: Path) -> None:
    """Save a binary or float mask as an 8-bit grayscale PNG."""
    if mask.dtype == bool:
        out = (mask.astype(np.uint8) * 255)
    elif mask.dtype in (np.float32, np.float64):
        out = np.clip(mask * 255.0, 0, 255).astype(np.uint8)
    else:
        out = mask.astype(np.uint8)
    # SAM 2 video propagation hands back shapes like (1, H, W) or (H, W, 1);
    # PIL's mode="L" only accepts a 2D array, so drop singleton axes.
    out = np.squeeze(out)
    if out.ndim != 2:
        raise ValueError(f"save_mask_png expects 2D after squeeze, got shape {out.shape}")
    # See save_png re: compress_level=1.
    Image.fromarray(out, mode="L").save(path, compress_level=1)


def distinct_color(idx: int) -> tuple[int, int, int]:
    """Stable distinct color for layer index (golden-ratio hue spacing)."""
    h = (idx * 0.61803398875) % 1.0
    s = 0.65 + 0.2 * ((idx >> 1) & 1)
    v = 0.85 + 0.1 * (idx & 1)
    r, g, b = colorsys.hsv_to_rgb(h, s, v)
    return int(r * 255), int(g * 255), int(b * 255)


def overlay_masks(plate: np.ndarray, masks: list[np.ndarray], alpha: float = 0.55) -> np.ndarray:
    """Composite N binary masks onto a plate with distinct colors.

    Stays in uint8 and only float-promotes the selected pixels per layer
    instead of the whole image — on a 5973×3982 plate that's a 285 MB
    float32 copy avoided in the inner loop.
    """
    out = plate.copy()  # uint8
    inv = np.float32(1.0 - alpha)
    a = np.float32(alpha)
    for i, m in enumerate(masks):
        color = np.array(distinct_color(i + 1), dtype=np.float32)
        sel = m.astype(bool)
        if not sel.any():
            continue
        region = out[sel].astype(np.float32)
        out[sel] = np.clip(region * inv + color * a, 0, 255).astype(np.uint8)
    return out


def _fill_holes(binary: np.ndarray) -> np.ndarray:
    """Fill any 0-valued region fully enclosed by 255-valued foreground.
    `binary` must be HxW uint8 with values in {0, 255}.
    """
    import cv2

    h, w = binary.shape
    # Pick a corner that's background so the flood seeds the exterior.
    seed: tuple[int, int] | None = None
    for y, x in [(0, 0), (0, w - 1), (h - 1, 0), (h - 1, w - 1)]:
        if binary[y, x] == 0:
            seed = (x, y)
            break
    if seed is None:
        # The full frame is foreground — no enclosed holes are possible.
        return binary.copy()
    ff = binary.copy()
    ff_mask = np.zeros((h + 2, w + 2), dtype=np.uint8)
    cv2.floodFill(ff, ff_mask, seed, 255)
    # ff now has exterior background → white. Inverting leaves only the
    # interior holes as white, which we OR back into the original foreground.
    holes = cv2.bitwise_not(ff)
    return cv2.bitwise_or(binary, holes)


def refine_alpha_guided(
    image_rgb: np.ndarray,
    alpha: np.ndarray,
    radius: int = 4,
    eps: float = 1e-4,
) -> np.ndarray:
    """Edge-aware refinement of `alpha` guided by `image_rgb` (He et al. 2010
    guided filter). Aligns alpha transitions to real image edges and fixes
    stair-step artifacts the matter leaves on hair/fur. Cheap — ~50 ms on a
    1080p plate, no extra deps.

    `eps` of 1e-4 (alpha in [0,1], guide in [0,1]) is the He paper's
    recommendation for matte refinement: small enough to preserve real edges,
    large enough to suppress quantization noise.
    """
    import cv2

    guide = cv2.cvtColor(image_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    a = alpha.astype(np.float32)
    if a.max() > 1.5:  # uint8 input
        a = a / 255.0

    ksize = (radius * 2 + 1, radius * 2 + 1)
    mean_I = cv2.boxFilter(guide, -1, ksize)
    mean_p = cv2.boxFilter(a, -1, ksize)
    corr_I = cv2.boxFilter(guide * guide, -1, ksize)
    corr_Ip = cv2.boxFilter(guide * a, -1, ksize)
    var_I = corr_I - mean_I * mean_I
    cov_Ip = corr_Ip - mean_I * mean_p
    ak = cov_Ip / (var_I + eps)
    bk = mean_p - ak * mean_I
    mean_ak = cv2.boxFilter(ak, -1, ksize)
    mean_bk = cv2.boxFilter(bk, -1, ksize)
    out = mean_ak * guide + mean_bk
    return np.clip(out, 0.0, 1.0).astype(np.float32)


def derive_trimap(
    mask: np.ndarray,
    edge_thickness: int = 10,
    image_rgb: np.ndarray | None = None,
    adaptive: bool = False,
) -> np.ndarray:
    """Build a trimap from a binary alpha. Returns uint8 {0, 128, 255}.

    Inner (eroded) -> opaque (255).
    Outer (dilated) -> background (0).
    Band in between -> unknown (128). Edge thickness is the half-width in pixels.

    Before deriving, fully-enclosed holes inside the foreground are filled.
    SAM masks frequently miss small interior regions (dark clothing patches,
    skin shadows) which propagate into the trimap as "definitely background"
    and force ViTMatte to render those pixels transparent — the classic
    "alpha has holes in the torso" failure mode.

    When `adaptive=True` and `image_rgb` is provided, the unknown band is
    locally widened where the source image has high gradient variance (hair,
    fur, motion blur, foliage). Smooth body edges keep the narrow band. The
    matter then gets enough room to find real transparency on alpha-permeable
    surfaces without paying matting cost on hard edges.
    """
    import cv2

    binary = (mask > 0.5).astype(np.uint8) * 255
    # Fill fully-enclosed holes inside the foreground. Outer boundary is
    # untouched so the dilated band still finds the true silhouette edge.
    filled = _fill_holes(binary)
    # Force odd kernel ≥3 px. A 1×1 ellipse is a no-op (erode == dilate ==
    # input), which produces an all-128 trimap that pymatting + ViTMatte
    # then reject. Even kernels make the dilation asymmetric by half a px.
    k = max(3, edge_thickness | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
    eroded = cv2.erode(filled, kernel, iterations=1)
    dilated = cv2.dilate(filled, kernel, iterations=1)
    trimap = np.full_like(filled, 128, dtype=np.uint8)
    trimap[eroded == 255] = 255
    trimap[dilated == 0] = 0

    if adaptive and image_rgb is not None:
        # Build a wider candidate band (3× edge_thickness). Inside the extra
        # ring (wide-band minus narrow-band), mark pixels unknown ONLY where
        # local gradient variance is high. Threshold is the 70th percentile
        # of variance INSIDE the extra ring, which adapts per-plate without
        # a global tuning knob.
        wide_k = max(3, (edge_thickness * 3) | 1)
        wide_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (wide_k, wide_k))
        wide_eroded = cv2.erode(filled, wide_kernel, iterations=1)
        wide_dilated = cv2.dilate(filled, wide_kernel, iterations=1)
        extra_ring = ((wide_dilated == 255) & (dilated == 0)) | (
            (wide_eroded == 0) & (eroded == 255)
        )
        if extra_ring.any():
            gray = cv2.cvtColor(image_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
            gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
            gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
            gmag = np.hypot(gx, gy)
            mean_g = cv2.boxFilter(gmag, -1, (7, 7))
            mean_g2 = cv2.boxFilter(gmag * gmag, -1, (7, 7))
            var_g = np.clip(mean_g2 - mean_g * mean_g, 0, None)
            thresh = float(np.percentile(var_g[extra_ring], 70))
            textured = (var_g > thresh) & extra_ring
            trimap[textured] = 128

    # pymatting + ViTMatte require the trimap to contain *all three* zones —
    # at minimum some 0 (definitely background) and some 255 (definitely
    # foreground). Edge cases that violate this:
    #   - Mask covers the whole frame → dilation never sees a zero, so no bg.
    #   - Mask is empty → erosion never sees a 255, so no fg.
    #   - Mask hugs the image border so tightly the dilated band wraps round.
    # We stamp a 1-pixel frame of background along the image edge and a 1px
    # seed of foreground at the eroded-mask centroid (or the brightest blob)
    # so the matter always gets a valid trimap. Real plates virtually never
    # have subject pixels right at the bezel, so a single-pixel border is a
    # safe nudge that doesn't change the matte visibly.
    if not np.any(trimap == 0):
        trimap[0, :] = 0
        trimap[-1, :] = 0
        trimap[:, 0] = 0
        trimap[:, -1] = 0
    if not np.any(trimap == 255):
        # Place a 3-pixel foreground seed at the brightest spot of the
        # original mask. Better than failing outright when the user gave us
        # a marginal mask.
        if np.any(filled == 255):
            ys, xs = np.where(filled == 255)
            cy, cx = int(np.median(ys)), int(np.median(xs))
            h, w = trimap.shape
            y0, y1 = max(0, cy - 1), min(h, cy + 2)
            x0, x1 = max(0, cx - 1), min(w, cx + 2)
            trimap[y0:y1, x0:x1] = 255
        else:
            # Mask is genuinely empty — degenerate input, can't matte.
            raise ValueError(
                "source mask is empty after preprocessing; nothing to matte"
            )
    return trimap
