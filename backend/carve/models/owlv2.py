"""OWLv2 + HQ-SAM 2: open-vocab grounding into SAM 2 boxes.

Different shape from SAM 3: OWLv2 returns *boxes* from text, and we then ask
HQ-SAM 2 to refine each box into a mask. The two-stage path beats SAM 3's
one-shot text→mask on small / cluttered / occluded subjects (OWLv2's
detection head is dedicated to localization where SAM 3 is generalist).

Apache-2.0 weights — clean license for client deliverables.

Exposed contract matches `carve.models.sam3.run_text_search` so `handle_search`
can branch cleanly on an `engine` param without reshaping its outputs.
"""
from __future__ import annotations

import logging
import threading

import numpy as np

from carve.models import sam_hq as sam_hq_mod
from carve.models.sam3 import TextInstance

log = logging.getLogger("carve.models.owlv2")

_LOCK = threading.Lock()
_MODEL = None
_PROCESSOR = None

CHECKPOINT = "google/owlv2-base-patch16-ensemble"


def _load_owlv2():
    global _MODEL, _PROCESSOR
    with _LOCK:
        if _MODEL is not None:
            return _PROCESSOR, _MODEL

        import torch
        from transformers import Owlv2ForObjectDetection, Owlv2Processor

        from carve.config import settings

        log.info("loading OWLv2 (%s) on %s", CHECKPOINT, settings.device)
        proc = Owlv2Processor.from_pretrained(CHECKPOINT, cache_dir=str(settings.hf_cache))
        # fp16 on CUDA: matches the rest of the matte stack and roughly halves
        # the VRAM footprint with no measurable detection-quality hit at this
        # model size (~155 M params).
        dtype = torch.float16 if settings.device == "cuda" else torch.float32
        model = Owlv2ForObjectDetection.from_pretrained(
            CHECKPOINT, cache_dir=str(settings.hf_cache), torch_dtype=dtype
        ).to(settings.device).eval()
        _PROCESSOR = proc
        _MODEL = model
        return proc, model


def run_text_search(
    image_rgb: np.ndarray,
    text: str,
    max_instances: int = 30,
    score_threshold: float = 0.10,
) -> list[TextInstance]:
    """OWLv2 detects → HQ-SAM 2 refines per box. Returns the same TextInstance
    list shape SAM 3 produces.

    `score_threshold` defaults higher than SAM 3 (0.10 vs 0.0) because OWLv2's
    confidence calibration is well-spread — anything below 0.10 is almost
    always a false positive in our testing.
    """
    import torch

    proc, model = _load_owlv2()
    h, w = image_rgb.shape[:2]

    # OWLv2 accepts a list of query lists, one per image. We give one image
    # with one query string. Comma-split for multi-target queries (e.g.
    # "a person, a dog") — matches the convention SAM 3 already accepts.
    queries = [[q.strip() for q in text.split(",") if q.strip()]]
    if not queries[0]:
        return []

    inputs = proc(text=queries, images=image_rgb, return_tensors="pt")
    inputs = {
        k: v.to(model.device, dtype=model.dtype if v.dtype.is_floating_point else v.dtype)
        for k, v in inputs.items()
    }
    with torch.no_grad():
        outputs = model(**inputs)

    target_sizes = torch.tensor([[h, w]], device=model.device)
    # Use the lowest threshold here; we filter ourselves below so the same
    # threshold knob behaves the same as in SAM 3.
    results = proc.post_process_grounded_object_detection(
        outputs=outputs, target_sizes=target_sizes, threshold=0.001
    )[0]

    boxes = results["boxes"].detach().float().cpu().numpy()  # (N, 4) xyxy
    scores = results["scores"].detach().float().cpu().numpy()  # (N,)
    # Sort by score descending and trim to a small candidate pool — HQ-SAM is
    # the expensive stage and we don't want to run it on hundreds of low-score
    # detections. Apply both the user threshold AND a hard noise floor (0.05)
    # so the SAM 3 default of score_threshold=0.0 doesn't leak OWLv2's long
    # tail of 0.001-confidence false positives into the result.
    noise_floor = 0.05
    effective_threshold = max(score_threshold, noise_floor)
    order = np.argsort(-scores)
    # Relative-score cutoff: with absolute thresholds alone, well-detected
    # subjects (top ~0.4) bring a long tail of 0.05-0.10 duplicates that all
    # bounce around the same target with slightly different boxes. Demand
    # candidates be at least 40% of the top score — this collapses the tail
    # without sacrificing real secondary subjects, which usually score within
    # 2× of the leader.
    top = float(scores[order[0]]) if len(order) else 0.0
    rel_floor = top * 0.4
    effective_threshold = max(effective_threshold, rel_floor)
    candidates = []
    # Take 2× the user-requested cap because IoU dedupe below will drop some
    # duplicates and we don't want to under-fill the result.
    cap = max_instances * 2
    for idx in order:
        s = float(scores[idx])
        if s < effective_threshold:
            break
        candidates.append((idx, s))
        if len(candidates) >= cap:
            break
    if not candidates:
        return []

    instances: list[TextInstance] = []
    accepted_masks: list[np.ndarray] = []
    for orig_idx, score in candidates:
        if len(instances) >= max_instances:
            break
        x1, y1, x2, y2 = (float(c) for c in boxes[orig_idx])
        # Clamp + sanity-check the box. OWLv2 occasionally emits a (0,0,0,0)
        # box for near-empty queries; skip rather than feed a degenerate prompt
        # into HQ-SAM (which would just hang on it).
        x1 = max(0.0, min(x1, w - 1))
        y1 = max(0.0, min(y1, h - 1))
        x2 = max(0.0, min(x2, w - 1))
        y2 = max(0.0, min(y2, h - 1))
        if x2 - x1 < 2 or y2 - y1 < 2:
            continue
        sam_out = sam_hq_mod.run_prompted(
            image_rgb, box=(x1, y1, x2, y2), multimask=False
        )
        masks = sam_out.get("masks") or []
        if not masks:
            continue
        mask = masks[0].astype(bool)
        ys, xs = np.where(mask)
        if ys.size == 0:
            continue
        # IoU dedupe: OWLv2 frequently emits multiple boxes around the same
        # object — different crops produce meaningfully different SAM masks
        # (head-only vs head+torso vs full body) so a tight 0.85 threshold
        # leaks duplicates. 0.6 still preserves genuinely separate subjects
        # — two adjacent people rarely share >60% mask overlap.
        is_dup = False
        for prev in accepted_masks:
            inter = int((mask & prev).sum())
            if inter == 0:
                continue
            union = int((mask | prev).sum())
            if union > 0 and inter / union > 0.6:
                is_dup = True
                break
        if is_dup:
            continue
        accepted_masks.append(mask)
        bx, by = int(xs.min()), int(ys.min())
        bw, bh = int(xs.max() - bx + 1), int(ys.max() - by + 1)
        instances.append(
            TextInstance(id=len(instances) + 1, mask=mask, score=score, bbox=(bx, by, bw, bh))
        )

    return instances


def detect_labels(
    image_rgb: np.ndarray,
    queries: list[str],
    score_threshold: float = 0.1,
    max_detections: int = 200,
) -> list[tuple[tuple[float, float, float, float], str, float]]:
    """Open-vocab detection only — no SAM refine. Returns (box_xyxy, label, score)
    for the highest-scoring detections.

    This is the cheap half of `run_text_search`: a single OWLv2 forward pass over
    a fixed vocabulary, used to put a best-guess name on auto-segment regions.
    HQ-SAM is deliberately NOT invoked here.
    """
    import torch

    queries = [q.strip() for q in queries if q.strip()]
    if not queries:
        return []

    proc, model = _load_owlv2()
    h, w = image_rgb.shape[:2]

    inputs = proc(text=[queries], images=image_rgb, return_tensors="pt")
    inputs = {
        k: v.to(model.device, dtype=model.dtype if v.dtype.is_floating_point else v.dtype)
        for k, v in inputs.items()
    }
    with torch.no_grad():
        outputs = model(**inputs)

    target_sizes = torch.tensor([[h, w]], device=model.device)
    results = proc.post_process_grounded_object_detection(
        outputs=outputs, target_sizes=target_sizes, threshold=0.001
    )[0]

    boxes = results["boxes"].detach().float().cpu().numpy()  # (N, 4) xyxy
    scores = results["scores"].detach().float().cpu().numpy()  # (N,)
    labels = results["labels"].detach().cpu().numpy()  # (N,) indices into queries

    out: list[tuple[tuple[float, float, float, float], str, float]] = []
    order = np.argsort(-scores)
    for idx in order[:max_detections]:
        s = float(scores[idx])
        if s < score_threshold:
            break
        li = int(labels[idx])
        if li < 0 or li >= len(queries):
            continue
        x1, y1, x2, y2 = (float(c) for c in boxes[idx])
        x1 = max(0.0, min(x1, w - 1))
        y1 = max(0.0, min(y1, h - 1))
        x2 = max(0.0, min(x2, w - 1))
        y2 = max(0.0, min(y2, h - 1))
        if x2 - x1 < 2 or y2 - y1 < 2:
            continue
        out.append(((x1, y1, x2, y2), queries[li], s))
    return out


def is_loaded() -> bool:
    return _MODEL is not None and _PROCESSOR is not None


def warmup() -> None:
    _load_owlv2()
