"""Crowd-scale individual person segmentation — Phase A + recall booster.

Goal: catch *every* individual person in a dense frame as a separate mask,
including small/distant people a single full-frame pass misses.

Primary engines (select via `engine`):

  • "sam3" (default): SAM 3 text-prompted instance segmentation for "person".
    Full-frame pass (large/foreground people, complete masks) + overlapping
    tiles (small/distant people). Detections touching a tile's *interior* edge
    are dropped (SAHI rule) so we never keep half a person.

  • "owlv2_sam2": OWLv2 grounds person boxes (tiled, same SAHI rule), then
    HQ-SAM 2 masks every merged box on the full plate. Fallback.

Optional recall booster (`detector_boost=True`): after the primary pass, run
OWLv2 person+head detection and box-prompt HQ-SAM 2 *only* where the primary
masks left a gap (occluded bodies still show a head). Gated by coverage so it
can never duplicate a person already found. This is the lever for the dense,
occluded tail where instance segmentation alone plateaus.

Both finish with overlap-preserving dedupe (merge only near-identical masks,
IoU > ~0.9) so a person 50 % occluded by another both survive. A bbox
pre-filter keeps the O(n²) dedupe cheap at hundreds of instances.
"""
from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np

log = logging.getLogger("carve.models.crowd")

PERSON_QUERIES = ["person", "man", "woman", "child", "pedestrian"]
# Heads stay visible when bodies are occluded — the booster's recall lever.
HEAD_QUERIES = ["person", "man", "woman", "head", "human head"]
SAM3_PROMPT = "person"

Progress = Callable[[float, str], None]
_BORDER = 3  # px: a detection within this of a tile edge "touches" it


@dataclass
class PersonInstance:
    id: int
    mask: np.ndarray  # bool, (H, W)
    score: float
    bbox: tuple[int, int, int, int]  # x, y, w, h
    source: str = "primary"  # "primary" (SAM3/OWLv2) or "boost" (detector fill)


# ── geometry helpers ─────────────────────────────────────────────────────────
def _iou_xyxy(a, b) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    area_a = max(0.0, ax2 - ax1) * max(0.0, ay2 - ay1)
    area_b = max(0.0, bx2 - bx1) * max(0.0, by2 - by1)
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def _xywh_to_xyxy(b):
    x, y, w, h = b
    return (float(x), float(y), float(x + w), float(y + h))


def _bboxes_overlap(a, b) -> bool:
    ax1, ay1, ax2, ay2 = _xywh_to_xyxy(a)
    bx1, by1, bx2, by2 = _xywh_to_xyxy(b)
    return not (ax2 <= bx1 or bx2 <= ax1 or ay2 <= by1 or by2 <= ay1)


def _box_coverage(union: np.ndarray, box_xyxy) -> float:
    """Fraction of a box's pixels already covered by the union mask."""
    h, w = union.shape
    x1, y1, x2, y2 = (int(round(v)) for v in box_xyxy)
    x1, y1 = max(0, x1), max(0, y1)
    x2, y2 = min(w, x2), min(h, y2)
    if x2 <= x1 or y2 <= y1:
        return 1.0
    sub = union[y1:y2, x1:x2]
    return float(sub.sum()) / float(sub.size) if sub.size else 1.0


def _mask_coverage(union: np.ndarray, mask: np.ndarray) -> float:
    area = int(mask.sum())
    if area == 0:
        return 1.0
    return float(np.logical_and(mask, union).sum()) / float(area)


def _tiles(w: int, h: int, tile: int, overlap: float):
    step = max(1, int(round(tile * (1.0 - overlap))))
    xs = list(range(0, max(1, w - tile + 1), step)) or [0]
    ys = list(range(0, max(1, h - tile + 1), step)) or [0]
    if xs[-1] + tile < w:
        xs.append(max(0, w - tile))
    if ys[-1] + tile < h:
        ys.append(max(0, h - tile))
    for y0 in ys:
        for x0 in xs:
            yield (max(0, x0), max(0, y0), min(w, x0 + tile), min(h, y0 + tile))


def _touches_interior(lx1, ly1, lx2, ly2, tw, th, x0, y0, x1, y1, w, h) -> bool:
    return (
        (lx1 <= _BORDER and x0 > 0)
        or (ly1 <= _BORDER and y0 > 0)
        or (lx2 >= tw - _BORDER and x1 < w)
        or (ly2 >= th - _BORDER and y1 < h)
    )


# ── SAM 3 primary path ───────────────────────────────────────────────────────
def _sam3_people_tiled(image_rgb, tile, overlap, score_threshold, max_per_call, progress, text=SAM3_PROMPT):
    from carve.models import sam3

    h, w = image_rgb.shape[:2]
    out: list[tuple[np.ndarray, float, tuple[int, int, int, int]]] = []
    for inst in sam3.run_text_search(image_rgb, text, max_per_call, score_threshold):
        out.append((np.asarray(inst.mask, dtype=bool), float(inst.score), inst.bbox))
    windows = list(_tiles(w, h, tile, overlap)) if max(h, w) > tile else []
    for i, (x0, y0, x1, y1) in enumerate(windows):
        if progress:
            progress(0.15 + 0.4 * (i / max(1, len(windows))), f"SAM 3 · tile {i + 1}/{len(windows)}")
        crop = image_rgb[y0:y1, x0:x1]
        tw, th = x1 - x0, y1 - y0
        for inst in sam3.run_text_search(crop, text, max_per_call, score_threshold):
            lx, ly, lw, lh = inst.bbox
            if _touches_interior(lx, ly, lx + lw, ly + lh, tw, th, x0, y0, x1, y1, w, h):
                continue
            full = np.zeros((h, w), dtype=bool)
            full[y0:y1, x0:x1] = np.asarray(inst.mask, dtype=bool)
            out.append((full, float(inst.score), (lx + x0, ly + y0, lw, lh)))
    log.info("crowd/sam3: %d raw instances (%d tiles + full)", len(out), len(windows))
    return out


# ── OWLv2 detection (used by fallback engine AND the booster) ─────────────────
def _box_nms(boxes, iou_thresh):
    kept = []
    for box, score in sorted(boxes, key=lambda b: -b[1]):
        if all(_iou_xyxy(box, kb) <= iou_thresh for kb, _ in kept):
            kept.append((box, score))
    return kept


def detect_people_tiled(image_rgb, tile=1024, overlap=0.2, score_threshold=0.05,
                        box_nms_iou=0.85, queries=None, progress=None):
    from carve.models import owlv2

    queries = queries or PERSON_QUERIES
    h, w = image_rgb.shape[:2]
    collected = []
    for box, _label, score in owlv2.detect_labels(image_rgb, queries, score_threshold):
        collected.append((box, score))
    windows = list(_tiles(w, h, tile, overlap)) if max(h, w) > tile else []
    for i, (x0, y0, x1, y1) in enumerate(windows):
        if progress:
            progress(0.15 + 0.35 * (i / max(1, len(windows))), f"OWLv2 · tile {i + 1}/{len(windows)}")
        crop = image_rgb[y0:y1, x0:x1]
        tw, th = x1 - x0, y1 - y0
        for (lx1, ly1, lx2, ly2), _label, score in owlv2.detect_labels(crop, queries, score_threshold):
            if _touches_interior(lx1, ly1, lx2, ly2, tw, th, x0, y0, x1, y1, w, h):
                continue
            collected.append(((lx1 + x0, ly1 + y0, lx2 + x0, ly2 + y0), score))
    return _box_nms(collected, box_nms_iou)


def _owlv2_hqsam_tiled(image_rgb, tile, overlap, score_threshold, progress):
    from carve.models import sam_hq

    boxes = detect_people_tiled(image_rgb, tile, overlap, score_threshold, progress=progress)
    if not boxes:
        return []
    if progress:
        progress(0.55, f"masking {len(boxes)} boxes (HQ-SAM 2)")
    masks = sam_hq.run_boxes(image_rgb, [b for b, _ in boxes])
    out = []
    for (_b, score), mask in zip(boxes, masks):
        if mask is None or not mask.any():
            continue
        ys, xs = np.where(mask)
        bbox = (int(xs.min()), int(ys.min()), int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1))
        out.append((mask.astype(bool), float(score), bbox))
    return out


# ── dedupe ────────────────────────────────────────────────────────────────────
def _dedupe(cands, mask_dedupe_iou, max_people, seed=None):
    """Greedy overlap-preserving dedupe. `seed` = already-kept instances the new
    candidates must also not duplicate. Returns list of (mask, score, bbox, source)."""
    kept = list(seed) if seed else []
    for mask, score, bbox, source in cands:
        is_dup = False
        for kmask, _ks, kbbox, _src in kept:
            if not _bboxes_overlap(bbox, kbbox):
                continue
            inter = int(np.logical_and(mask, kmask).sum())
            if inter == 0:
                continue
            union = int(np.logical_or(mask, kmask).sum())
            if union > 0 and inter / union > mask_dedupe_iou:
                is_dup = True
                break
        if not is_dup:
            kept.append((mask, score, bbox, source))
        if len(kept) >= max_people:
            break
    return kept


# ── public entry point ───────────────────────────────────────────────────────
def segment_crowd(
    image_rgb: np.ndarray,
    engine: str = "sam3",
    text: str = "person",
    max_people: int = 1000,
    tile: int = 1024,
    overlap: float = 0.2,
    score_threshold: float = 0.05,
    mask_dedupe_iou: float = 0.9,
    detector_boost: bool = False,
    boost_uncovered: float = 0.5,
    progress: Progress | None = None,
) -> list[PersonInstance]:
    """Tiled detect/segment → dedupe → optional detector recall-boost → people."""
    if progress:
        progress(0.15, f"tiled person detection ({engine})")

    if engine == "owlv2_sam2":
        primary = _owlv2_hqsam_tiled(image_rgb, tile, overlap, score_threshold, progress)
    else:  # "sam3"
        primary = _sam3_people_tiled(
            image_rgb, tile, overlap, score_threshold,
            max_per_call=min(max_people, 300), progress=progress, text=text,
        )
    if not primary and not detector_boost:
        return []

    primary.sort(key=lambda c: -c[1])
    if progress:
        progress(0.7, f"dedupe {len(primary)} masks")
    kept = _dedupe([(m, s, b, "primary") for m, s, b in primary], mask_dedupe_iou, max_people)
    n_primary = len(kept)

    # ── recall booster: fill gaps the primary pass missed ────────────────────
    if detector_boost and len(kept) < max_people:
        from carve.models import sam_hq

        if progress:
            progress(0.78, "detector recall-boost (OWLv2 person+head)")
        h, w = image_rgb.shape[:2]
        union = np.zeros((h, w), dtype=bool)
        for m, _s, _b, _src in kept:
            union |= m
        boxes = detect_people_tiled(
            image_rgb, tile, overlap, max(0.03, score_threshold - 0.02), queries=HEAD_QUERIES,
        )
        # Only boxes mostly in *uncovered* area are candidate misses.
        miss = [(b, sc) for b, sc in boxes if _box_coverage(union, b) < boost_uncovered]
        bmasks = sam_hq.run_boxes(image_rgb, [b for b, _ in miss]) if miss else []
        bcands = []
        for (_b, sc), mask in zip(miss, bmasks):
            if mask is None or not mask.any():
                continue
            # SAM can snap a head box onto a person already found — re-check coverage.
            if _mask_coverage(union, mask) >= boost_uncovered:
                continue
            ys, xs = np.where(mask)
            bbox = (int(xs.min()), int(ys.min()), int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1))
            bcands.append((mask.astype(bool), float(sc), bbox, "boost"))
        bcands.sort(key=lambda c: -c[1])
        kept = _dedupe(bcands, mask_dedupe_iou, max_people, seed=kept)
        log.info("crowd boost: %d miss-boxes → %d added", len(miss), len(kept) - n_primary)

    out = [
        PersonInstance(id=i, mask=m, score=s, bbox=b, source=src)
        for i, (m, s, b, src) in enumerate(kept, start=1)
    ]
    log.info("crowd/%s: %d primary + %d boost = %d people",
             engine, n_primary, len(out) - n_primary, len(out))
    return out
