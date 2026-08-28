"""Run SAM prompted + ViTMatte at user-specified (x, y) for visual verification."""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "backend"))

from carve.models import sam, vitmatte  # noqa: E402
from carve.utils.image import (  # noqa: E402
    derive_trimap,
    load_image_rgb,
    save_mask_png,
    save_png,
)


def main(image_path: Path, out_dir: Path, x: float, y: float, edge: int = 15) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    img = load_image_rgb(image_path)
    print(f"image {img.shape}  prompt=({x}, {y})  edge_thickness={edge}")

    t = time.time()
    res = sam.run_prompted(img, points=[(x, y)], point_labels=[1], multimask=True)
    scores = [f"{s:.3f}" for s in res["scores"]]
    print(f"[prompt] {time.time() - t:.2f}s  scores={scores}")

    best = max(range(len(res["scores"])), key=lambda i: res["scores"][i])
    save_mask_png(res["masks"][best], out_dir / "prompt_best.png")

    trimap = derive_trimap(res["masks"][best], edge_thickness=edge)
    save_png(trimap, out_dir / "trimap.png")

    t = time.time()
    alpha = vitmatte.run_matte(img, trimap)
    print(f"[matte]  {time.time() - t:.2f}s  alpha mean={alpha.mean():.3f}  max={alpha.max():.3f}")
    save_mask_png(alpha, out_dir / "alpha.png")

    # Composite: plate * alpha on a neutral background for visual QC
    bg = (img.astype(float) * 0.15).astype("uint8")
    fg_a = alpha[..., None]
    comp = (img.astype(float) * fg_a + bg.astype(float) * (1 - fg_a)).astype("uint8")
    save_png(comp, out_dir / "composite.png")


if __name__ == "__main__":
    img_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample_inputs/test_frame.jpg")
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("sample_inputs/_prompt_out")
    x = float(sys.argv[3]) if len(sys.argv) > 3 else 2800.0
    y = float(sys.argv[4]) if len(sys.argv) > 4 else 1100.0
    edge = int(sys.argv[5]) if len(sys.argv) > 5 else 15
    main(img_path, out, x, y, edge)
