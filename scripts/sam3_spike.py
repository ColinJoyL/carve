"""SAM 3 spike: run point, text, and concept-multi prompts on the test plate
and dump masks + side-by-side comparisons next to SAM 2's baseline.

Run on the GPU host:
    cd /data/sam3-spike
    HF_HOME=/data/hf_cache .venv/bin/python /data/carve/scripts/sam3_spike.py \\
        /data/carve/sample_inputs/test_frame.jpg \\
        /data/carve/sample_inputs/_sam3
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image

from sam3.model_builder import build_sam3_image_model
from sam3.model.sam3_image_processor import Sam3Processor


def overlay(plate: np.ndarray, mask: np.ndarray, color=(0, 255, 100), alpha=0.55) -> np.ndarray:
    out = plate.astype(np.float32)
    sel = mask.astype(bool)
    c = np.array(color, dtype=np.float32)
    out[sel] = (1 - alpha) * out[sel] + alpha * c
    return np.clip(out, 0, 255).astype(np.uint8)


def save_mask(mask: np.ndarray, path: Path) -> None:
    m = np.squeeze(mask)
    Image.fromarray((m.astype(np.uint8) * 255), mode="L").save(path)


def to_bool_2d(m) -> np.ndarray:
    arr = m.cpu().numpy() if hasattr(m, "cpu") else np.asarray(m)
    arr = np.squeeze(arr)
    if arr.dtype != bool:
        arr = arr > 0.5
    return arr


def main(plate_path: str, out_dir: str, enable_point: bool = True):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    plate = np.array(Image.open(plate_path).convert("RGB"))
    print(f"plate: {plate.shape}")

    t = time.time()
    model = build_sam3_image_model(
        load_from_HF=True,
        enable_segmentation=True,
        enable_inst_interactivity=enable_point,  # needed for point/box prompts
    )
    print(f"loaded SAM 3 image model in {time.time() - t:.1f}s")

    processor = Sam3Processor(model)
    pil = Image.fromarray(plate)

    t = time.time()
    state = processor.set_image(pil)
    print(f"set_image: {time.time() - t:.2f}s")

    # ─── 1) Text prompt: "person" — should pick up both men as instances ─────
    t = time.time()
    res = processor.set_text_prompt(state=state, prompt="person")
    print(f"text 'person': {time.time() - t:.2f}s")
    masks = res["masks"]  # (N, H, W)
    scores = res["scores"]
    print(f"  found {len(masks)} masks, scores={[f'{float(s):.2f}' for s in scores[:5]]}")
    # Save each instance + combined overlay
    over = plate.copy().astype(np.float32)
    palette = [(34, 197, 94), (236, 72, 153), (251, 191, 36), (96, 165, 250), (167, 139, 250)]
    for i, m in enumerate(masks[:8]):
        m_np = to_bool_2d(m)
        save_mask(m_np, out / f"text_person_inst{i:02d}.png")
        c = np.array(palette[i % len(palette)], dtype=np.float32)
        over[m_np] = 0.45 * over[m_np] + 0.55 * c
    Image.fromarray(np.clip(over, 0, 255).astype(np.uint8)).save(out / "text_person_overlay.png")

    # ─── 2) Text prompt: "the man on the left" ───────────────────────────────
    t = time.time()
    res = processor.set_text_prompt(state=state, prompt="the man on the left")
    print(f"text 'man on left': {time.time() - t:.2f}s")
    masks2 = res["masks"]
    scores2 = res["scores"]
    print(f"  found {len(masks2)} masks, scores={[f'{float(s):.2f}' for s in scores2[:3]]}")
    if len(masks2) > 0:
        m = to_bool_2d(masks2[0])
        save_mask(m, out / "text_left_man.png")
        Image.fromarray(overlay(plate, m, color=(34, 197, 94))).save(
            out / "text_left_man_overlay.png"
        )

    # ─── 3) Same point as our SAM 2 test: (1900, 1200) — Riteish torso ───────
    # Note: SAM 3's image processor takes prompts via set_text_prompt for text and
    # likely a separate API for points/boxes. Per the README example, the
    # primary prompted interface is text. Point prompts go through the
    # underlying predictor; if available we use them, otherwise we use a tight
    # box around the point.
    try:
        from sam3.model_builder import build_sam3_predictor
        predictor = build_sam3_predictor()
        predictor.set_image(plate)
        masks3, scores3, _ = predictor.predict(
            point_coords=np.array([[1900, 1200]], dtype=np.float32),
            point_labels=np.array([1], dtype=np.int32),
            multimask_output=True,
        )
        print(f"point (1900,1200): {len(masks3)} candidates, scores={[f'{float(s):.2f}' for s in scores3]}")
        for i, m in enumerate(masks3):
            save_mask(to_bool_2d(m), out / f"point_cand_{i}.png")
        best = int(np.argmax(scores3))
        m = to_bool_2d(masks3[best])
        Image.fromarray(overlay(plate, m, color=(34, 197, 94))).save(out / "point_best_overlay.png")
    except Exception as e:
        print(f"point predictor path failed ({e}); skipped — text path is the SAM 3 primary interface")

    print("done. outputs in", out)


if __name__ == "__main__":
    plate = sys.argv[1] if len(sys.argv) > 1 else "/data/carve/sample_inputs/test_frame.jpg"
    outdir = sys.argv[2] if len(sys.argv) > 2 else "/data/carve/sample_inputs/_sam3"
    main(plate, outdir)
