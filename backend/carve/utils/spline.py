"""Tier-1 alpha-mask → animated spline export.

Lead's brief, paraphrased: artists need to take an alpha matte from Carve
and use it as a Nuke / AE / Silhouette roto layer. Two export formats:

  • HARD-EDGE — binary alpha (already shipping as alpha.png / alpha.exr).

  • ANIMATED SPLINE — vector outline of the matte, one closed polyline
    per frame, animated across the sequence. Lead acknowledged this is
    R&D-grade ("there's a paper out in market"). What we have today is
    intentionally simple:

      1. Threshold the alpha at 0.5 → binary mask.
      2. cv2.findContours gets the outer hull. Take the LARGEST contour
         (the subject's main silhouette). Inner holes are dropped — most
         comp packages can't represent disjoint regions in one roto
         shape anyway.
      3. cv2.approxPolyDP simplifies to N control points using a
         pixel-error budget proportional to plate size. Comp artists
         can keyframe these directly.
      4. No temporal correspondence — point 0 of frame N is not the
         same physical location as point 0 of frame N+1. That's the
         "real animated spline" R&D the lead mentioned. Compositors
         can still use this as a starting roto and rebuild
         correspondence themselves.

Output formats:

  • SVG-per-frame — most portable, opens in After Effects (Convert to
    Shape Layer) and most NLE roto tools.
  • Nuke .nk — direct paste into a Nuke comp. Generates a Roto node
    with one Bezier shape per frame.

ASS / Mocha / Silhouette formats are intentionally deferred — they have
binary or proprietary serialisations. SVG + Nuke covers 95% of comp use.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass

import numpy as np

log = logging.getLogger("carve.spline")


@dataclass
class SplineFrame:
    """One frame's roto outline. Points are in plate-pixel space."""

    frame_number: int
    width: int
    height: int
    # Closed polyline — first and last points coincide, drop the last on emit
    # if the format prefers an open list.
    points: list[tuple[float, float]]


def alpha_to_outline(
    alpha: np.ndarray,
    *,
    max_points: int = 64,
    min_points: int = 8,
    threshold: int = 127,
) -> list[tuple[float, float]]:
    """Convert a single grayscale alpha to a closed-polyline outline.

    `alpha` is uint8 HxW. `max_points` caps the resulting vertex count
    so a 4K plate doesn't emit 5000 control points per frame — that's
    unworkable in a roto editor. Returns an empty list if the mask has
    no foreground.
    """
    import cv2

    binary = (alpha > threshold).astype(np.uint8) * 255
    if not np.any(binary):
        return []

    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        return []
    # Largest = the subject's main silhouette. We ignore other regions
    # (holes, smaller subjects) — Tier-2 will support multiple shapes.
    contour = max(contours, key=cv2.contourArea)

    # Binary-search epsilon to land near max_points. cv2.approxPolyDP
    # collapses runs of near-collinear vertices; epsilon is the pixel
    # error budget. Larger ε → fewer points.
    lo, hi = 0.5, max(alpha.shape) * 0.05
    pts = contour
    for _ in range(20):
        mid = (lo + hi) / 2
        pts = cv2.approxPolyDP(contour, epsilon=mid, closed=True)
        n = len(pts)
        if n > max_points:
            lo = mid
        elif n < min_points and mid > 0.6:
            hi = mid
        else:
            break

    # Flatten to (x, y) pairs in plate pixel coords.
    return [(float(p[0][0]), float(p[0][1])) for p in pts]


def to_svg(frames: list[SplineFrame]) -> str:
    """Per-frame SVG bundled into a single multi-frame document.

    Each frame is a <g> with a data-frame attribute so DCC import scripts
    can pick the one they want. After Effects users can drop the SVG onto
    a comp and Convert to Shape Layer per frame.
    """
    if not frames:
        return '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'

    w = frames[0].width
    h = frames[0].height
    parts: list[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
        f'viewBox="0 0 {w} {h}" data-n-frames="{len(frames)}">',
        '<style>.rotopath{fill:none;stroke:#10b981;stroke-width:2;}</style>',
    ]
    for f in frames:
        d = _points_to_path(f.points)
        parts.append(
            f'<g data-frame="{f.frame_number}">'
            f'<path class="rotopath" d="{d}"/>'
            f'</g>'
        )
    parts.append("</svg>")
    return "\n".join(parts)


def to_nuke(frames: list[SplineFrame], project_name: str = "carve_roto") -> str:
    """Nuke .nk snippet — paste into a comp to land a Roto node with the
    animation curves baked in. Uses Nuke's Bezier shape format with one
    shape per frame, switched on the timeline by frame_number.

    Note: this is the *linear-tangent* fast path — control points get
    flat tangents so curves render as polylines. Tier-2 R&D could fit
    real bezier tangents from local curvature.
    """
    if not frames:
        return f'# Carve roto export for {project_name} — no frames'
    w = frames[0].width
    h = frames[0].height
    lines: list[str] = [
        '# Carve roto export — paste into a Nuke comp',
        f'# Project: {project_name}',
        f'# Frames: {len(frames)} ({frames[0].frame_number}–{frames[-1].frame_number})',
        f'# Plate dims: {w}x{h}',
        'Roto {',
        f' format "{w} {h} 0 0 {w} {h} 1 carve_plate"',
        ' curves {',
        '  layer {',
        '   name root',
    ]
    for i, f in enumerate(frames):
        # Nuke's roto Y is flipped vs image-pixel Y; convert here.
        flipped = [(x, h - y) for x, y in f.points]
        coords = " ".join(f"{x:.2f} {y:.2f}" for x, y in flipped)
        lines.append(
            f'   bezier {{ name shape_{i} frame {f.frame_number} '
            f'points {{ {coords} }} closed true }}'
        )
    lines.extend([
        '  }',
        ' }',
        '}',
    ])
    return "\n".join(lines)


def _points_to_path(pts: list[tuple[float, float]]) -> str:
    """SVG path d= attribute, closed polyline."""
    if not pts:
        return ""
    parts = [f"M {pts[0][0]:.2f} {pts[0][1]:.2f}"]
    for x, y in pts[1:]:
        parts.append(f"L {x:.2f} {y:.2f}")
    parts.append("Z")
    return " ".join(parts)


# ─── Tier-2: Lucas-Kanade temporal tracking ──────────────────────────────────

def track_outline_lk(
    plate_paths: list,  # list of pathlib.Path
    seed_points: list[tuple[float, float]],
    *,
    win_size: int = 21,
    max_level: int = 3,
) -> list[list[tuple[float, float]]]:
    """Track an outline of `seed_points` across `plate_paths` using OpenCV's
    sparse pyramidal Lucas-Kanade optical flow.

    For each frame i in 1..N-1, we feed the points from frame i-1 + the two
    plate images and get back the corresponding points in frame i. Points
    that the tracker reports as "lost" inherit the previous frame's
    position so the polygon stays closed — better an imperfect last-known
    point than a hole in the spline.

    Returns one polyline per frame (including frame 0, which is just the
    seed). Lengths are uniform across frames, so `result[t][i]` is the
    same physical point as `result[t+1][i]` — the temporal correspondence
    that tier-1 didn't have.

    License-clean: cv2 LK is Apache-2.0. Quality tops out on slow rigid
    motion; fast / occluded subjects drift. A future ML tracker (TAPIR,
    CoTracker3) would plug in alongside this and share the same output
    shape.
    """
    import cv2
    import numpy as np
    from PIL import Image

    if len(plate_paths) < 2:
        return [list(seed_points)]

    # cv2 LK wants float32 (N, 1, 2). Build the seed array once.
    prev_pts = np.array(seed_points, dtype=np.float32).reshape(-1, 1, 2)

    # Read frame 0 to grayscale.
    def _gray(path) -> "np.ndarray":
        with Image.open(path) as im:
            arr = np.array(im.convert("L"), dtype=np.uint8)
        return arr

    prev_gray = _gray(plate_paths[0])
    frames_out: list[list[tuple[float, float]]] = [list(seed_points)]

    lk_params = dict(
        winSize=(win_size, win_size),
        maxLevel=max_level,
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    )

    for i in range(1, len(plate_paths)):
        next_gray = _gray(plate_paths[i])
        next_pts, status, _err = cv2.calcOpticalFlowPyrLK(
            prev_gray, next_gray, prev_pts, None, **lk_params,
        )
        # status is (N, 1) uint8 — 1 == tracked OK, 0 == lost.
        if next_pts is None or status is None:
            # Total tracker failure — replay previous polygon and keep going.
            frames_out.append(frames_out[-1])
            prev_gray = next_gray
            continue
        merged = np.where(status.reshape(-1, 1, 1) == 1, next_pts, prev_pts)
        frames_out.append([
            (float(p[0][0]), float(p[0][1])) for p in merged
        ])
        prev_pts = merged
        prev_gray = next_gray

    return frames_out
