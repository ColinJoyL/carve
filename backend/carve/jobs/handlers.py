from __future__ import annotations

import logging
from typing import Any

import numpy as np

from carve.jobs.registry import register
from carve.jobs.runner import runner
from carve.models import birefnet, matanyone as matanyone_mod, pymatting_engine, sam, vitmatte
from carve.models import propainter as propainter_mod
from carve.models import sam2_video as sam2_video_mod
from carve.models import sam3 as sam3_mod
from carve.models import sam_hq
from carve.storage import storage
from carve.utils.exr import write_alpha_exr, write_objectid_exr
from carve.utils.image import (
    derive_trimap,
    load_image_rgb,
    overlay_masks,
    refine_alpha_guided,
    save_mask_png,
    save_png,
)

log = logging.getLogger("carve.jobs.handlers")


def _progress(job_id: str, fraction: float, stage: str) -> None:
    job = runner.get(job_id)
    if job is not None:
        job.set_progress(fraction, stage)


def _foreground_score(area: int, bbox: tuple[int, int, int, int], W: int, H: int) -> float:
    """Heuristic prior for "this layer is probably the subject".

    SAM auto returns masks sorted by raw area. On most production shots the
    largest mask is the background (sky, window, ceiling, wall), not the
    subject. Score combines three signals:
      - centroid near (0.5, 0.6): subjects sit slightly below frame center
      - area peaks at ~10 % of frame (typical full-body in portrait shots);
        decays both ways so tiny clutter and huge backgrounds rank below
      - penalty for touching the top/side frame edges: classic background tell
    Bottom-touching is *not* penalised — subjects routinely crop at the feet.
    """
    x, y, w, h = bbox
    frame_area = float(W * H)
    area_frac = area / frame_area if frame_area > 0 else 0.0
    cx = (x + w / 2.0) / W if W > 0 else 0.5
    cy = (y + h / 2.0) / H if H > 0 else 0.5
    center_dist = ((cx - 0.5) ** 2 + (cy - 0.6) ** 2) ** 0.5
    center_score = max(0.0, 1.0 - center_dist * 1.5)
    # Triangle peak at 10 % of frame area. Falls off in either direction.
    area_target = 0.10
    if area_frac < 0.002:
        area_score = area_frac / 0.002
    else:
        area_score = max(0.0, 1.0 - abs(area_frac - area_target) / area_target * 0.5)
    top_touch = y <= 0
    left_touch = x <= 0
    right_touch = (x + w) >= (W - 1)
    edge_pen = (0.30 if top_touch else 0.0) + (0.10 if left_touch else 0.0) + (0.10 if right_touch else 0.0)
    return 0.5 * center_score + 0.4 * area_score - edge_pen


# Default open-vocab labelling list for auto regions. Deliberately broad and
# people/VFX-leaning; callers can override via the `label_vocab` param. Regions
# with no confident match stay unlabelled (label=None) and the UI falls back to
# "Region N".
DEFAULT_REGION_VOCAB = [
    "person", "face", "hair", "hand", "arm", "leg", "clothing", "shoe", "hat",
    "bag", "glasses", "dog", "cat", "horse", "bird", "animal", "car", "truck",
    "bus", "motorcycle", "bicycle", "boat", "airplane", "tree", "plant",
    "flower", "grass", "building", "wall", "window", "door", "sky", "cloud",
    "mountain", "water", "road", "floor", "ceiling", "furniture", "chair",
    "table", "bottle", "cup", "book", "phone", "laptop", "screen", "food",
    "ball", "sign", "light",
]


def _iou_xyxy(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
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


def _label_regions(
    plate: np.ndarray,
    masks: list[Any],
    vocab: list[str],
    min_iou: float = 0.3,
) -> dict[int, tuple[str, float]]:
    """Best-effort region naming: one OWLv2 detection pass, then match each
    region's bbox to the highest-IoU detection. Returns {mask_id: (label, score)}.

    Wrapped by the caller in try/except — any failure must leave the auto job
    itself intact (regions just stay unlabelled).
    """
    from carve.models import owlv2

    detections = owlv2.detect_labels(plate, vocab, score_threshold=0.1)
    if not detections:
        return {}
    out: dict[int, tuple[str, float]] = {}
    for m in masks:
        x, y, w, h = m.bbox
        region_box = (float(x), float(y), float(x + w), float(y + h))
        best_label: str | None = None
        best_iou = min_iou
        best_score = 0.0
        for dbox, dlabel, dscore in detections:
            iou = _iou_xyxy(region_box, dbox)
            if iou >= best_iou:
                best_iou = iou
                best_label = dlabel
                best_score = dscore
        if best_label is not None:
            out[m.id] = (best_label, best_score)
    return out


@register("auto")
async def handle_auto(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    _progress(job_id, 0.05, "loading plate")
    plate_path = storage.plate_file(params["plate_id"])
    plate = load_image_rgb(plate_path)

    # Make the cold-load wait visible. Without this the bar sits at "running
    # auto-mask generation" for 15 s while the user wonders if it crashed.
    if not sam.is_loaded():
        _progress(job_id, 0.10, "loading SAM 2 weights (first run, ~15 s)")
    _progress(job_id, 0.15, "running SAM 2 auto-mask generation")
    masks = sam.run_auto(
        plate,
        max_masks=int(params.get("max_masks", 50)),
        points_per_side=int(params.get("points_per_side", 24)),
        pred_iou_thresh=float(params.get("pred_iou_thresh", 0.7)),
        stability_score_thresh=float(params.get("stability_score_thresh", 0.85)),
        min_mask_region_area=int(params.get("min_mask_region_area", 200)),
        crop_n_layers=int(params.get("crop_n_layers", 0)),
    )

    # Optional open-vocab naming. Runs while SAM 2 is still resident (OWLv2 is
    # ~155 M params, coexists with SAM 2 as it already does in the search path).
    # Any failure here must not fail the segmentation job.
    region_labels: dict[int, tuple[str, float]] = {}
    if params.get("label_regions") and masks:
        _progress(job_id, 0.55, "naming regions (OWLv2)")
        try:
            vocab = params.get("label_vocab") or DEFAULT_REGION_VOCAB
            region_labels = _label_regions(plate, masks, vocab)
        except Exception:  # noqa: BLE001 — labelling is best-effort
            log.warning("region labelling failed; continuing unlabelled", exc_info=True)
            region_labels = {}

    # GPU work is done; let the next queued GPU job start while this one
    # finishes its PNG/EXR encode on CPU. Cuts head-of-line blocking from
    # ~13 s p95 down to ~3 s for the next matte/prompt waiting behind us.
    runner.release_gpu_early()

    _progress(job_id, 0.75, f"writing {len(masks)} layer PNGs + overlay")
    # Overlay is a preview shown in the right rail, never a deliverable.
    # Downsample to 1024 longest side before compositing so the per-mask
    # blend runs on ~5 % the pixels of a 5973×3982 plate. PNG encode also
    # collapses from a 70 MB write to ~2 MB. ~3-4 s saved per auto job.
    import cv2
    h0, w0 = plate.shape[:2]
    longest = max(h0, w0)
    if longest > 1024:
        scale = 1024 / longest
        nw, nh = round(w0 * scale), round(h0 * scale)
        plate_small = cv2.resize(plate, (nw, nh), interpolation=cv2.INTER_AREA)
        masks_small = [
            cv2.resize(m.mask.astype(np.uint8), (nw, nh), interpolation=cv2.INTER_NEAREST)
            for m in masks
        ]
        overlay = overlay_masks(plate_small, masks_small)
    else:
        overlay = overlay_masks(plate, [m.mask for m in masks])
    save_png(overlay, out_dir / "overlay.png")

    layer_files: list[str] = []
    layer_meta: list[dict[str, Any]] = []
    for m in masks:
        fname = f"layer_{m.id:03d}.png"
        save_mask_png(m.mask, out_dir / fname)
        layer_files.append(fname)
        label_match = region_labels.get(m.id)
        layer_meta.append({
            "id": m.id, "area": m.area, "bbox": list(m.bbox),
            "predicted_iou": m.predicted_iou, "stability_score": m.stability_score,
            "file": fname,
            "score": _foreground_score(m.area, m.bbox, w0, h0),
            "label": label_match[0] if label_match else None,
            "label_score": label_match[1] if label_match else None,
        })
    # Re-order by foreground-prior so the picker UI's first tile is the most
    # likely subject. Area-sorted defaults put the window/sky/wall up front on
    # architectural shots — see the 8217123 comparison run.
    layer_meta.sort(key=lambda r: -r["score"])

    exr_file: str | None = None
    if params.get("export_all_exr", True) and masks:
        _progress(job_id, 0.9, "writing ObjectId EXR")
        exr_path = out_dir / "objectid.exr"
        write_objectid_exr(
            exr_path,
            plate,
            [m.mask for m in masks],
            layer_names=[f"layer_{m.id:03d}" for m in masks],
        )
        exr_file = exr_path.name

    _progress(job_id, 1.0, "done")
    return {
        "n_masks": len(masks),
        "overlay": "overlay.png",
        "layers": layer_meta,
        "exr": exr_file,
        "manifest": "objectid.manifest.json" if exr_file else None,
    }


@register("prompt")
async def handle_prompt(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    _progress(job_id, 0.1, "loading plate")
    plate_path = storage.plate_file(params["plate_id"])
    plate = load_image_rgb(plate_path)

    points = [(p["x"], p["y"]) for p in params.get("points", [])]
    labels = [int(p["label"]) for p in params.get("points", [])]
    box = tuple(params["box"]) if params.get("box") else None

    engine = params.get("engine", "sam_hq")
    use_hq = engine == "sam_hq" and sam_hq.is_available()
    if use_hq:
        if not sam_hq.is_loaded():
            _progress(job_id, 0.25, "loading HQ-SAM 2 weights (first run, ~15 s)")
        _progress(job_id, 0.4, "running HQ-SAM 2 prompted predict")
        res = sam_hq.run_prompted(
            plate,
            points=points or None,
            point_labels=labels or None,
            box=box,
            multimask=bool(params.get("multimask", True)),
        )
    else:
        if not sam.is_loaded():
            _progress(job_id, 0.25, "loading SAM 2 weights (first run, ~15 s)")
        _progress(job_id, 0.4, "running SAM 2 prompted predict")
        res = sam.run_prompted(
            plate,
            points=points or None,
            point_labels=labels or None,
            box=box,
            multimask=bool(params.get("multimask", True)),
        )

    runner.release_gpu_early()
    _progress(job_id, 0.8, "writing candidates")
    candidates: list[dict[str, Any]] = []
    for i, (m, s) in enumerate(zip(res["masks"], res["scores"], strict=True)):
        fname = f"cand_{i}.png"
        save_mask_png(m, out_dir / fname)
        candidates.append({"index": i, "score": s, "file": fname})

    best_idx = max(range(len(res["scores"])), key=lambda i: res["scores"][i]) if res["scores"] else 0
    if res["masks"]:
        save_mask_png(res["masks"][best_idx], out_dir / "best.png")

    _progress(job_id, 1.0, "done")
    return {
        "candidates": candidates,
        "best_index": best_idx,
        "best": "best.png" if res["masks"] else None,
    }


def _load_parent_mask(
    parent_job_id: str,
    mask_index: int,
    plate_id: str | None = None,
) -> np.ndarray:
    from carve.jobs.runner import runner as r
    parent = r.get(parent_job_id)
    if parent is None or parent.status.value != "succeeded" or parent.result is None:
        raise ValueError(f"parent job {parent_job_id} not usable")
    out_dir = storage.output_dir(parent_job_id)
    if parent.kind == "auto":
        layers = parent.result.get("layers", [])
        if not layers:
            raise ValueError("parent auto job produced no layers")
        if mask_index < 0 or mask_index >= len(layers):
            raise IndexError(f"mask_index {mask_index} out of range (0..{len(layers) - 1})")
        path = out_dir / layers[mask_index]["file"]
    elif parent.kind == "prompt":
        path = out_dir / (parent.result.get("best") or f"cand_{mask_index}.png")
    elif parent.kind == "search":
        instances = parent.result.get("instances", [])
        if not instances:
            raise ValueError("parent search job returned no instances")
        if mask_index == -1:
            # Union ALL instance masks into one combined mask.
            from PIL import Image as _Img
            union = None
            for inst in instances:
                m = np.array(_Img.open(out_dir / inst["file"]).convert("L"))
                union = m if union is None else np.maximum(union, m)
            return union
        idx = max(0, min(mask_index, len(instances) - 1))
        path = out_dir / instances[idx]["file"]
    elif parent.kind in ("propagate", "matte_video"):
        # Both kinds produce one mask per frame keyed by plate_id. Same
        # lookup shape — lets clean_plate consume either a SAM 2 propagation
        # (binary subject mask) or a matte_video alpha (soft mask, will be
        # binarised by ProPainter's dilation).
        files = parent.result.get("files", []) or []
        if not files:
            raise ValueError(f"parent {parent.kind} job produced no files")
        if plate_id is None:
            raise ValueError(f"plate_id required to derive from {parent.kind} parent")
        match = next((f for f in files if f.get("plate_id") == plate_id), None)
        if match is None:
            raise ValueError(
                f"{parent.kind} parent has no frame for plate {plate_id}"
            )
        path = out_dir / match["file"]
    else:
        raise ValueError(f"cannot derive trimap from parent kind {parent.kind}")
    from PIL import Image
    return np.array(Image.open(path).convert("L"))


@register("matte")
async def handle_matte(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    engine = str(params.get("engine", "pymatting"))

    _progress(job_id, 0.05, "loading plate")
    plate_path = storage.plate_file(params["plate_id"])
    plate = load_image_rgb(plate_path)

    if engine == "birefnet":
        # Trimap-free path: BiRefNet predicts alpha straight from the plate.
        if not birefnet.is_loaded():
            _progress(job_id, 0.2, "loading BiRefNet weights (first run, ~10–15 s)")
        _progress(job_id, 0.3, "running BiRefNet")
        alpha = birefnet.run_matte_plate(plate)

        runner.release_gpu_early()
        _progress(job_id, 0.85, "writing alpha PNG + EXR")
        save_mask_png(alpha, out_dir / "alpha.png")
        write_alpha_exr(out_dir / "alpha.exr", alpha)
        _progress(job_id, 1.0, "done")
        return {
            "engine": engine,
            "alpha": "alpha.png",
            "alpha_exr": "alpha.exr",
            "trimap": None,
            "edge_thickness": None,
            "source": "trimap_free",
            "source_job_id": None,
        }

    # Trimap-driven path: pymatting (default) or vitmatte
    if params.get("trimap_plate_id"):
        trimap_path = storage.plate_file(params["trimap_plate_id"])
        from PIL import Image
        trimap = np.array(Image.open(trimap_path).convert("L"))
    elif params.get("derive_from_job_id"):
        parent_mask = _load_parent_mask(
            params["derive_from_job_id"],
            int(params.get("derive_mask_index", 0)),
            plate_id=params.get("plate_id"),
        )
        trimap = derive_trimap(
            parent_mask,
            edge_thickness=int(params.get("edge_thickness", 10)),
            image_rgb=plate,
            adaptive=bool(params.get("adaptive_trimap", True)),
        )
    elif params.get("painted_mask_png_b64"):
        # Hand-painted source mask from the in-app brush. Decode → grayscale →
        # trimap so it reuses the same fg/bg/unknown derivation pymatting and
        # ViTMatte expect. Mask is in painter resolution; the plate may be
        # higher-res, so we resize back up here to plate dims with NEAREST so
        # the binary edges aren't smeared before erode/dilate.
        import base64
        import io
        from PIL import Image
        b64 = params["painted_mask_png_b64"]
        try:
            raw = base64.b64decode(b64, validate=False)
        except Exception as e:  # noqa: BLE001
            raise ValueError("painted_mask_png_b64 is not valid base64") from e
        try:
            painted = Image.open(io.BytesIO(raw)).convert("L")
        except Exception as e:  # noqa: BLE001
            raise ValueError("painted_mask_png_b64 is not a decodable PNG") from e
        if painted.size != (plate.shape[1], plate.shape[0]):
            painted = painted.resize((plate.shape[1], plate.shape[0]), Image.Resampling.NEAREST)
        painted_arr = np.array(painted)
        trimap = derive_trimap(
            painted_arr,
            edge_thickness=int(params.get("edge_thickness", 10)),
            image_rgb=plate,
            adaptive=bool(params.get("adaptive_trimap", True)),
        )
    else:
        raise ValueError(
            f"matte engine {engine!r} needs trimap_plate_id, derive_from_job_id, or painted_mask_png_b64"
        )

    save_png(trimap, out_dir / "trimap.png")

    if engine == "vitmatte":
        if not vitmatte.is_loaded():
            _progress(job_id, 0.3, "loading ViTMatte weights (first run, ~20 s)")
        _progress(job_id, 0.4, "running ViTMatte")
        alpha = vitmatte.run_matte(plate, trimap)
    elif engine == "pymatting":
        _progress(job_id, 0.4, "running pymatting (closed-form)")
        alpha = pymatting_engine.run_matte(plate, trimap)
    else:
        raise ValueError(f"unknown matte engine: {engine!r}")

    runner.release_gpu_early()

    refine_alpha = bool(params.get("refine_alpha", True))
    if refine_alpha:
        _progress(job_id, 0.80, "refining alpha (guided filter)")
        alpha = refine_alpha_guided(plate, alpha)

    foreground_file: str | None = None
    if bool(params.get("estimate_foreground", False)):
        _progress(job_id, 0.83, "estimating unmixed foreground RGB")
        from pymatting import estimate_foreground_ml
        img_f = plate.astype(np.float64) / 255.0
        alpha_f = alpha.astype(np.float64) if alpha.dtype != np.uint8 else alpha.astype(np.float64) / 255.0
        # Solves I = α·F + (1−α)·B for F so the matte composites onto new
        # backgrounds without color bleed from the original plate.
        fg = estimate_foreground_ml(img_f, alpha_f)
        fg_u8 = np.clip(fg * 255.0, 0, 255).astype(np.uint8)
        save_png(fg_u8, out_dir / "foreground.png")
        foreground_file = "foreground.png"

    _progress(job_id, 0.85, "writing alpha PNG + EXR")
    save_mask_png(alpha, out_dir / "alpha.png")
    write_alpha_exr(out_dir / "alpha.exr", alpha)

    _progress(job_id, 1.0, "done")
    source_label = (
        "trimap_plate" if params.get("trimap_plate_id")
        else "painted" if params.get("painted_mask_png_b64")
        else "derived"
    )
    return {
        "engine": engine,
        "alpha": "alpha.png",
        "alpha_exr": "alpha.exr",
        "trimap": "trimap.png",
        "edge_thickness": int(params.get("edge_thickness", 10)),
        "source": source_label,
        "source_job_id": params.get("derive_from_job_id"),
        "foreground": foreground_file,
        "refined": refine_alpha,
    }


# Group-noun expansion for text search. Typing a collective/plural noun
# expands to a set of concrete queries so the grounding model pulls every
# instance (OWLv2 / SAM 3 both comma-split into multiple targets and dedupe).
# Only listed words are rewritten; any other phrase passes through verbatim.
QUERY_EXPANSIONS: dict[str, list[str]] = {
    "people": ["person", "man", "woman", "child", "pedestrian"],
    "person": ["person", "man", "woman", "child"],
    "persons": ["person", "man", "woman", "child"],
    "humans": ["person", "man", "woman", "child"],
    "everyone": ["person", "man", "woman", "child"],
    "crowd": ["person", "man", "woman", "child", "pedestrian"],
    "faces": ["face", "head"],
    "cars": ["car", "truck", "van"],
    "vehicles": ["car", "truck", "bus", "van", "motorcycle", "bicycle"],
    "trees": ["tree", "plant", "bush"],
    "animals": ["dog", "cat", "horse", "bird", "animal"],
}


def _expand_query(text: str) -> str:
    """Rewrite known group nouns into a comma-joined target list; pass anything
    else through unchanged. Dedupes case-insensitively, preserving order."""
    parts = [p.strip() for p in text.split(",") if p.strip()]
    expanded: list[str] = []
    for p in parts:
        expanded.extend(QUERY_EXPANSIONS.get(p.lower(), [p]))
    seen: set[str] = set()
    out: list[str] = []
    for q in expanded:
        k = q.lower()
        if k not in seen:
            seen.add(k)
            out.append(q)
    return ", ".join(out)


@register("search")
async def handle_search(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    _progress(job_id, 0.1, "loading plate")
    plate_path = storage.plate_file(params["plate_id"])
    plate = load_image_rgb(plate_path)

    raw_text = str(params["text"])
    query_text = _expand_query(raw_text) if params.get("expand_query", True) else raw_text

    engine = str(params.get("engine", "sam3"))
    if engine == "owlv2_sam2":
        from carve.models import owlv2 as owlv2_mod

        if not owlv2_mod.is_loaded():
            _progress(job_id, 0.2, "loading OWLv2 weights (first run, ~15 s)")
        _progress(job_id, 0.3, "OWLv2 grounding text → boxes → HQ-SAM 2 masks")
        instances = owlv2_mod.run_text_search(
            plate,
            text=query_text,
            max_instances=int(params.get("max_instances", 30)),
            score_threshold=float(params.get("score_threshold", 0.10)),
        )
    else:
        if not sam3_mod.is_loaded():
            _progress(job_id, 0.2, "loading SAM 3 weights (first run, ~30–60 s)")
        _progress(job_id, 0.3, "running SAM 3 text search")
        instances = sam3_mod.run_text_search(
            plate,
            text=query_text,
            max_instances=int(params.get("max_instances", 30)),
            score_threshold=float(params.get("score_threshold", 0.0)),
        )

    runner.release_gpu_early()
    _progress(job_id, 0.7, f"writing {len(instances)} instance PNGs")
    overlay = overlay_masks(plate, [i.mask for i in instances])
    save_png(overlay, out_dir / "overlay.png")

    instance_meta: list[dict[str, Any]] = []
    for inst in instances:
        fname = f"inst_{inst.id:03d}.png"
        save_mask_png(inst.mask, out_dir / fname)
        instance_meta.append({
            "id": inst.id,
            "score": inst.score,
            "bbox": list(inst.bbox),
            "file": fname,
        })

    _progress(job_id, 1.0, "done")
    return {
        "text": str(params["text"]),
        "n_instances": len(instances),
        "overlay": "overlay.png",
        "instances": instance_meta,
    }


@register("crowd")
async def handle_crowd(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    """Phase A: segment every individual person in a (possibly dense) frame.

    Tiled detection → full-frame HQ-SAM masks → overlap-preserving dedupe.
    Returns one mask per person plus a coverage fraction for QC.
    """
    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    _progress(job_id, 0.05, "loading plate")
    plate = load_image_rgb(storage.plate_file(params["plate_id"]))
    h0, w0 = plate.shape[:2]

    from carve.models import crowd as crowd_mod

    people = crowd_mod.segment_crowd(
        plate,
        engine=str(params.get("engine", "sam3")),
        text=str(params.get("text") or "person"),
        max_people=int(params.get("max_people", 1000)),
        tile=int(params.get("tile_size", 1024)),
        overlap=float(params.get("tile_overlap", 0.2)),
        score_threshold=float(params.get("score_threshold", 0.05)),
        mask_dedupe_iou=float(params.get("mask_dedupe_iou", 0.9)),
        detector_boost=bool(params.get("detector_boost", False)),
        progress=lambda f, s: _progress(job_id, f, s),
    )
    n_boost = sum(1 for p in people if p.source == "boost")

    runner.release_gpu_early()

    _progress(job_id, 0.82, f"writing {len(people)} person PNGs + overlay")

    union = np.zeros((h0, w0), dtype=bool)
    instance_meta: list[dict[str, Any]] = []
    for p in people:
        fname = f"person_{p.id:04d}.png"
        save_mask_png(p.mask, out_dir / fname)
        union |= p.mask
        instance_meta.append({
            "id": p.id, "score": p.score, "bbox": list(p.bbox),
            "area": int(p.mask.sum()), "file": fname, "source": p.source,
        })
    coverage = float(union.sum()) / float(h0 * w0) if h0 * w0 else 0.0

    # Uniform-color overlay: all crowd instances share one tint so the
    # colour stays consistent across frames (no per-instance ID colours).
    import cv2
    longest = max(h0, w0)
    if longest > 1024:
        scale = 1024 / longest
        nw, nh = round(w0 * scale), round(h0 * scale)
        plate_small = cv2.resize(plate, (nw, nh), interpolation=cv2.INTER_AREA)
        union_small = cv2.resize(union.astype(np.uint8), (nw, nh), interpolation=cv2.INTER_NEAREST)
        overlay = overlay_masks(plate_small, [union_small])
    else:
        overlay = overlay_masks(plate, [union.astype(np.uint8)])
    save_png(overlay, out_dir / "overlay.png")
    save_mask_png(union, out_dir / "union.png")

    # ── final export: compact ObjectID EXR (RGBA + single `id` matte) + a zip
    # bundle of every per-person mask. include_per_layer=False keeps the EXR
    # small at crowd scale; the `id` channel + manifest is the standard Nuke
    # ObjectID workflow (isolate person N with id == N).
    exr_file = manifest_file = zip_file = None
    if people:
        import json
        import zipfile

        _progress(job_id, 0.9, "writing ObjectID EXR")
        exr_path = out_dir / "objectid.exr"
        write_objectid_exr(
            exr_path,
            plate,
            [p.mask for p in people],
            layer_names=[f"person_{p.id:04d}" for p in people],
            include_per_layer=False,
        )
        exr_file = exr_path.name
        manifest_file = "objectid.manifest.json"
        (out_dir / "people.json").write_text(json.dumps(instance_meta, indent=2))

        _progress(job_id, 0.96, "bundling export zip")
        zip_path = out_dir / "crowd_export.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.write(exr_path, exr_file)
            zf.write(out_dir / manifest_file, manifest_file)
            zf.write(out_dir / "people.json", "people.json")
            zf.write(out_dir / "overlay.png", "overlay.png")
            zf.write(out_dir / "union.png", "union.png")
            for m in instance_meta:
                zf.write(out_dir / m["file"], m["file"])
        zip_file = zip_path.name

    _progress(job_id, 1.0, "done")
    return {
        "n_people": len(people),
        "n_boost_added": n_boost,
        "overlay": "overlay.png",
        "instances": instance_meta,
        "coverage": coverage,
        "frame": [w0, h0],
        "exr": exr_file,
        "manifest": manifest_file,
        "union": "union.png",
        "export_zip": zip_file,
    }


@register("propagate")
async def handle_propagate(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    """Sparse-keyframe mask propagation using SAM 2's video predictor.

    Input: a list of plate IDs in frame order + a small dict of keyframes,
    each keyframe being {frame_index, mask_png_b64}. SAM 2 propagates from
    each keyframe forward and backward in time, filling in every other frame.

    Output: one alpha PNG per plate, named `frame_{NNNN}.png`, plus a small
    manifest mapping plate_id → output filename.
    """
    import base64
    import io
    from PIL import Image

    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    plate_ids = params["plate_ids"]
    keyframes_in = params.get("keyframes") or []
    if not plate_ids:
        raise ValueError("propagate needs at least one plate_id")
    if not keyframes_in:
        raise ValueError("propagate needs at least one keyframe")

    _progress(job_id, 0.02, "resolving plates")
    frame_paths: list = []
    for pid in plate_ids:
        frame_paths.append(storage.plate_file(pid))

    _progress(job_id, 0.04, "decoding keyframes")
    keyframes: dict[int, np.ndarray] = {}
    for kf in keyframes_in:
        idx = int(kf["frame_index"])
        if idx < 0 or idx >= len(plate_ids):
            raise ValueError(f"keyframe frame_index {idx} out of range 0..{len(plate_ids) - 1}")
        try:
            raw = base64.b64decode(kf["mask_png_b64"], validate=False)
        except Exception as e:  # noqa: BLE001
            raise ValueError(f"keyframe {idx} mask is not valid base64") from e
        try:
            mask_img = Image.open(io.BytesIO(raw)).convert("L")
        except Exception as e:  # noqa: BLE001
            raise ValueError(f"keyframe {idx} mask is not a decodable PNG") from e
        # Resize the keyframe to the corresponding plate's dimensions if needed
        # so the video predictor sees consistent shapes.
        with Image.open(frame_paths[idx]) as plate_img:
            tgt = plate_img.size
        if mask_img.size != tgt:
            mask_img = mask_img.resize(tgt, Image.Resampling.NEAREST)
        keyframes[idx] = np.array(mask_img)

    def _progress_cb(frac: float, stage: str) -> None:
        # Map propagator's 0..1 into 0.05..0.95 of the job.
        _progress(job_id, 0.05 + frac * 0.90, stage)

    if not sam2_video_mod.is_loaded():
        _progress(job_id, 0.05, "loading SAM 2 video predictor (first run, ~30 s)")
    masks = sam2_video_mod.propagate_masks(frame_paths, keyframes, progress=_progress_cb)

    runner.release_gpu_early()
    _progress(job_id, 0.96, f"writing {len(masks)} per-frame PNGs")
    pad = max(4, len(str(len(plate_ids) - 1)))
    files: list[dict[str, Any]] = []
    for i, pid in enumerate(plate_ids):
        mask = masks.get(i)
        if mask is None:
            # Frame had no propagation result — emit a zero mask so the
            # output is uniform.
            with Image.open(frame_paths[i]) as plate_img:
                w, h = plate_img.size
            mask = np.zeros((h, w), dtype=np.uint8)
        fname = f"frame_{i:0{pad}d}.png"
        save_mask_png(mask, out_dir / fname)
        files.append({"plate_id": pid, "frame_index": i, "file": fname})

    _progress(job_id, 1.0, "done")
    return {
        "n_frames": len(plate_ids),
        "n_keyframes": len(keyframes),
        "files": files,
        "pad": pad,
    }


@register("matte_video")
async def handle_matte_video(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    """MatAnyone 2: temporally-stable alpha across a frame sequence.

    Owns its own propagation — feed it a frame list + a single seed mask on
    frame 0, get a per-frame alpha PNG out the other side. No SAM 2 video
    propagation step required (MatAnyone replaces it). The existing per-frame
    `matte` jobs remain available; this is a parallel path opted into via
    `engine="matanyone"` on the refine endpoint.
    """
    import base64
    import io

    from PIL import Image

    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    plate_ids = params.get("plate_ids") or []
    if not plate_ids:
        raise ValueError("matte_video needs at least one plate_id")

    _progress(job_id, 0.02, "resolving plates")
    frame_paths = [storage.plate_file(pid) for pid in plate_ids]

    seed_mask: np.ndarray | None = None
    seed_source = "unknown"
    if params.get("seed_mask_png_b64"):
        try:
            raw = base64.b64decode(params["seed_mask_png_b64"], validate=False)
        except Exception as e:  # noqa: BLE001
            raise ValueError("seed_mask_png_b64 is not valid base64") from e
        seed_mask = np.array(Image.open(io.BytesIO(raw)).convert("L"))
        seed_source = "painted"
    elif params.get("derive_from_job_id"):
        # Take the seed from a prior propagate / search / prompt result's
        # first frame. Reuses the existing mask-loading helper so any
        # update to that loader benefits us automatically.
        seed_mask = _load_parent_mask(
            params["derive_from_job_id"],
            int(params.get("derive_mask_index", 0)),
            plate_id=plate_ids[0],
        )
        seed_source = f"derived:{params['derive_from_job_id']}"
    else:
        raise ValueError(
            "matte_video needs seed_mask_png_b64 or derive_from_job_id"
        )

    if seed_mask is None or not np.any(seed_mask > 0):
        raise ValueError("matte_video seed mask is empty (no foreground pixels)")

    # Align seed mask to frame 0 dimensions — propagate-derived masks already
    # match, but painted masks may come in at painter resolution.
    with Image.open(frame_paths[0]) as plate_img:
        tgt = plate_img.size  # (W, H)
    if (seed_mask.shape[1], seed_mask.shape[0]) != tgt:
        seed_mask = np.array(
            Image.fromarray(seed_mask.astype(np.uint8)).resize(tgt, Image.Resampling.NEAREST)
        )

    if not matanyone_mod.is_loaded():
        _progress(job_id, 0.05, "loading MatAnyone 2 weights (first run, ~10 s)")

    def _cb(frac: float, stage: str) -> None:
        # MatAnyone reports 0..1 internally; map into 0.10..0.92 of the job.
        _progress(job_id, 0.10 + frac * 0.82, stage)

    alphas = matanyone_mod.run_matte_sequence(
        frame_paths,
        seed_mask,
        n_warmup=int(params.get("n_warmup", 10)),
        r_erode=int(params.get("r_erode", 10)),
        r_dilate=int(params.get("r_dilate", 10)),
        max_size=int(params.get("max_size", -1)),
        progress=_cb,
    )

    runner.release_gpu_early()

    _progress(job_id, 0.94, f"writing {len(alphas)} per-frame alphas")
    pad = max(4, len(str(len(plate_ids) - 1)))
    files: list[dict[str, Any]] = []
    for i, pid in enumerate(plate_ids):
        alpha = alphas.get(i)
        if alpha is None:
            with Image.open(frame_paths[i]) as plate_img:
                w, h = plate_img.size
            alpha = np.zeros((h, w), dtype=np.uint8)
        fname = f"frame_{i:0{pad}d}.png"
        save_mask_png(alpha, out_dir / fname)
        files.append({"plate_id": pid, "frame_index": i, "file": fname})

    _progress(job_id, 1.0, "done")
    return {
        "engine": "matanyone",
        "n_frames": len(plate_ids),
        "seed_source": seed_source,
        "files": files,
        "pad": pad,
    }


@register("clean_plate")
async def handle_clean_plate(job_id: str, params: dict[str, Any]) -> dict[str, Any]:
    """ProPainter video inpainting — remove the masked subject across a
    sequence and fill the hole with a temporally consistent background.

    Consumes per-frame masks from a prior propagate / matte_video job.
    Writes per-frame inpainted PNGs to the job's output dir plus a preview
    MP4 for quick review.
    """
    from PIL import Image
    import io
    import imageio  # noqa: F401 — verifies dep at handler entry

    out_dir = storage.output_dir(job_id)
    out_dir.mkdir(parents=True, exist_ok=True)

    plate_ids: list[str] = list(params.get("plate_ids") or [])
    if not plate_ids:
        raise ValueError("clean_plate needs plate_ids")
    mask_job_id = params.get("mask_job_id")
    if not mask_job_id:
        raise ValueError("clean_plate needs mask_job_id (a propagate or matte_video result)")

    _progress(job_id, 0.02, "resolving plates")
    frame_paths = [storage.plate_file(pid) for pid in plate_ids]

    _progress(job_id, 0.04, "loading per-frame masks from parent job")
    masks_by_frame: dict[int, np.ndarray] = {}
    for i, pid in enumerate(plate_ids):
        # _load_parent_mask accepts propagate + matte_video and returns a
        # uint8 [0..255] grayscale mask aligned to the plate's resolution.
        m = _load_parent_mask(mask_job_id, mask_index=0, plate_id=pid)
        masks_by_frame[i] = m

    if not any(np.any(masks_by_frame[i] > 0) for i in range(len(plate_ids))):
        raise ValueError(
            f"all masks from parent {mask_job_id} are empty — nothing to remove"
        )

    engine = str(params.get("engine") or "propainter")
    if engine == "void":
        # VOID (Netflix, CVPR 2026) — physics-aware video object removal.
        # Wins where ProPainter ghosts and DiffuEraser hallucinates: locked-
        # off cameras with large human-subject masks. Built on CogVideoX-
        # Fun-V1.5-5b-InP; runs in its own Python 3.11 venv at
        # /mnt/persistent/void_proto/.venv. See run_carve_bridge.py for
        # the JSON wire format.
        import json as _json  # noqa: PLC0415
        import os as _os  # noqa: PLC0415
        import subprocess  # noqa: PLC0415

        _progress(job_id, 0.06, "running VOID (loads ~30 s, then refines)")

        mask_dir = out_dir / "_masks"
        mask_dir.mkdir(exist_ok=True)
        mask_paths_void: list[str] = []
        pad_in = max(4, len(str(len(plate_ids) - 1)))
        for i in range(len(plate_ids)):
            mp = mask_dir / f"mask_{i:0{pad_in}d}.png"
            Image.fromarray(masks_by_frame[i].astype("uint8"), mode="L").save(mp)
            mask_paths_void.append(str(mp))

        bridge_input = {
            "frame_paths": [str(p) for p in frame_paths],
            "mask_paths": mask_paths_void,
            "output_dir": str(out_dir),
            "fps": int(params.get("preview_fps", 24)),
            # VOID caps at 672 internally — its quadmask config trains at
            # 384x672. Honour that as the default.
            "max_img_size": int(params.get("max_size", 672) or 672),
            # Sane background prompt; the frontend can override this once
            # we expose a control for it.
            "bg_prompt": str(params.get("bg_prompt") or "a clean background scene"),
            "mask_dilation_iter": int(params.get("mask_dilation", 8)),
        }
        proc = subprocess.run(
            [
                "/mnt/persistent/void_proto/.venv/bin/python",
                "/mnt/persistent/void_proto/run_carve_bridge.py",
            ],
            input=_json.dumps(bridge_input),
            capture_output=True,
            text=True,
            timeout=3600,
            check=False,
        )
        if proc.returncode != 0:
            tail = proc.stderr[-800:] if proc.stderr else "no stderr"
            raise RuntimeError(f"VOID bridge failed: {tail}")
        result_json = _json.loads(proc.stdout.strip().splitlines()[-1])

        try:
            for mp in mask_paths_void:
                _os.unlink(mp)
            mask_dir.rmdir()
        except OSError:
            pass

        files = [
            {"plate_id": plate_ids[i], "frame_index": i, "file": _os.path.basename(p)}
            for i, p in enumerate(result_json["frames"])
        ]
        pad = max(4, len(str(len(plate_ids) - 1)))
        _progress(job_id, 1.0, "done")
        return {
            "engine": "void",
            "n_frames": len(plate_ids),
            "mask_job_id": mask_job_id,
            "files": files,
            "pad": pad,
            "preview": "preview.mp4",
        }

    if engine == "diffueraser":
        # Subprocess bridge — DiffuEraser has its own Python 3.9 venv at
        # /mnt/persistent/diffueraser_proto/.venv because its diffusers /
        # transformers / torch pins are incompatible with carve's main env.
        # See run_carve_bridge.py for the JSON wire format.
        import json as _json  # noqa: PLC0415
        import os as _os  # noqa: PLC0415
        import subprocess  # noqa: PLC0415

        _progress(job_id, 0.06, "running DiffuEraser (loads ~30 s, then refines)")

        # Persist per-frame masks for the bridge — DiffuEraser muxes them
        # into an mp4 internally before inference.
        mask_dir = out_dir / "_masks"
        mask_dir.mkdir(exist_ok=True)
        mask_paths: list[str] = []
        pad_in = max(4, len(str(len(plate_ids) - 1)))
        for i in range(len(plate_ids)):
            mp = mask_dir / f"mask_{i:0{pad_in}d}.png"
            Image.fromarray(masks_by_frame[i].astype("uint8"), mode="L").save(mp)
            mask_paths.append(str(mp))

        bridge_input = {
            "frame_paths": [str(p) for p in frame_paths],
            "mask_paths": mask_paths,
            "output_dir": str(out_dir),
            "fps": int(params.get("preview_fps", 24)),
            "max_img_size": int(params.get("max_size", 960) or 960),
            "video_length": None,
            "mask_dilation_iter": int(params.get("mask_dilation", 8)),
        }
        proc = subprocess.run(
            [
                "/mnt/persistent/diffueraser_proto/.venv/bin/python",
                "/mnt/persistent/diffueraser_proto/run_carve_bridge.py",
            ],
            input=_json.dumps(bridge_input),
            capture_output=True,
            text=True,
            timeout=3600,
            check=False,
        )
        if proc.returncode != 0:
            tail = proc.stderr[-800:] if proc.stderr else "no stderr"
            raise RuntimeError(f"DiffuEraser bridge failed: {tail}")
        result_json = _json.loads(proc.stdout.strip().splitlines()[-1])

        # Tidy up the per-frame mask scratch dir.
        try:
            for mp in mask_paths:
                _os.unlink(mp)
            mask_dir.rmdir()
        except OSError:
            pass

        files = [
            {"plate_id": plate_ids[i], "frame_index": i, "file": _os.path.basename(p)}
            for i, p in enumerate(result_json["frames"])
        ]
        pad = max(4, len(str(len(plate_ids) - 1)))
        _progress(job_id, 1.0, "done")
        return {
            "engine": "diffueraser",
            "n_frames": len(plate_ids),
            "mask_job_id": mask_job_id,
            "files": files,
            "pad": pad,
            "preview": "preview.mp4",
        }

    # ── Default: ProPainter ──────────────────────────────────────────
    if not propainter_mod.is_loaded():
        _progress(job_id, 0.06, "loading ProPainter weights (first run, ~10–15 s)")

    def _cb(frac: float, stage: str) -> None:
        # ProPainter reports 0..1 internally; map into 0.08..0.92 of the job.
        _progress(job_id, 0.08 + frac * 0.84, stage)

    rgb_by_frame = propainter_mod.run_inpaint_sequence(
        frame_paths,
        masks_by_frame,
        mask_dilation=int(params.get("mask_dilation", 4)),
        neighbor_length=int(params.get("neighbor_length", 10)),
        ref_stride=int(params.get("ref_stride", 10)),
        subvideo_length=int(params.get("subvideo_length", 80)),
        raft_iter=int(params.get("raft_iter", 20)),
        max_size=int(params.get("max_size", -1)),
        fp16=bool(params.get("fp16", True)),
        progress=_cb,
    )

    runner.release_gpu_early()

    _progress(job_id, 0.94, f"writing {len(rgb_by_frame)} per-frame PNGs")
    pad = max(4, len(str(len(plate_ids) - 1)))
    files: list[dict[str, Any]] = []
    for i, pid in enumerate(plate_ids):
        rgb = rgb_by_frame.get(i)
        if rgb is None:
            # Defensive: emit the source plate as-is so the output frame
            # count matches the input.
            with Image.open(frame_paths[i]) as src:
                rgb = np.array(src.convert("RGB"))
        fname = f"frame_{i:0{pad}d}.png"
        save_png(rgb, out_dir / fname)
        files.append({"plate_id": pid, "frame_index": i, "file": fname})

    # Preview MP4 for quick visual QA. Source of truth remains the PNG
    # frames; the MP4 is convenience-only.
    _progress(job_id, 0.97, "encoding preview MP4")
    try:
        import imageio.v2 as iio  # noqa: PLC0415
        frames_sorted = [rgb_by_frame[i] for i in range(len(plate_ids)) if rgb_by_frame.get(i) is not None]
        if frames_sorted:
            iio.mimwrite(
                str(out_dir / "preview.mp4"),
                frames_sorted,
                fps=int(params.get("preview_fps", 24)),
                quality=7,
                macro_block_size=1,  # tolerate non-16-multiple sizes
            )
    except Exception as e:  # noqa: BLE001
        # Preview is convenience-only; a failure here shouldn't fail the job.
        log.warning("clean_plate preview mp4 encode failed: %s", e)

    _progress(job_id, 1.0, "done")
    return {
        "engine": "propainter",
        "n_frames": len(plate_ids),
        "mask_job_id": mask_job_id,
        "files": files,
        "pad": pad,
        "preview": "preview.mp4",
    }


_ = runner  # keep import live for FastAPI startup
