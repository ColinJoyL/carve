"""End-to-end smoke test on a real image. Run on a CUDA-capable host."""
from __future__ import annotations

import sys
import time
from pathlib import Path

import torch

sys.path.insert(0, str(Path(__file__).parent.parent / "backend"))

from carve.models import sam, vitmatte  # noqa: E402
from carve.utils.exr import write_objectid_exr  # noqa: E402
from carve.utils.image import (  # noqa: E402
    derive_trimap,
    load_image_rgb,
    overlay_masks,
    save_mask_png,
    save_png,
)


def main(image_path: Path, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    img = load_image_rgb(image_path)
    print(f"image: {img.shape} dtype={img.dtype}")

    # 1) Auto multi-ID
    t = time.time()
    masks = sam.run_auto(img, max_masks=30)
    print(f"[auto] {len(masks)} masks in {time.time() - t:.2f}s")
    save_png(overlay_masks(img, [m.mask for m in masks]), out_dir / "overlay.png")
    exr_path = out_dir / "objectid.exr"
    write_objectid_exr(
        exr_path,
        img,
        [m.mask for m in masks],
        [f"layer_{m.id:03d}" for m in masks],
    )
    print(f"   wrote overlay.png + objectid.exr ({exr_path.stat().st_size / 1e6:.1f} MB)")

    # 2) Prompted SAM at image center
    h, w = img.shape[:2]
    t = time.time()
    res = sam.run_prompted(img, points=[(w / 2, h / 2)], point_labels=[1], multimask=True)
    scores = [f"{s:.3f}" for s in res["scores"]]
    print(f"[prompt] {len(res['masks'])} candidates in {time.time() - t:.2f}s, scores={scores}")
    best = max(range(len(res["scores"])), key=lambda i: res["scores"][i])
    save_mask_png(res["masks"][best], out_dir / "prompt_best.png")

    # 3) ViTMatte on the best prompted mask
    trimap = derive_trimap(res["masks"][best], edge_thickness=12)
    save_png(trimap, out_dir / "trimap.png")
    t = time.time()
    alpha = vitmatte.run_matte(img, trimap)
    print(f"[matte] alpha {alpha.shape} in {time.time() - t:.2f}s, mean={alpha.mean():.3f}")
    save_mask_png(alpha, out_dir / "alpha.png")

    print(f"VRAM: {torch.cuda.memory_allocated() / 1e9:.2f} GB")
    print("files:", sorted(p.name for p in out_dir.iterdir()))


if __name__ == "__main__":
    img = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample_inputs/test_frame.jpg")
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("sample_inputs/_test_out")
    main(img, out)
