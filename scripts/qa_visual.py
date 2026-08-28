"""Render side-by-side visual proof of all three features on one plate.

Outputs (in --out dir):
  00_input.png                — the plate, slightly downsized for compact display
  01_auto_overlay.png         — colored multi-mask viz with layer IDs labelled
  02_auto_layers.png          — grid of top-N individual extracted layers (cutouts)
  03_prompt_marker.png        — plate with the prompt point drawn on it
  04_prompt_mask.png          — raw SAM mask (the silhouette)
  04_prompt_composite.png     — plate * mask, neutral bg
  05_matte_trimap.png         — derived trimap (white/gray/black)
  06_matte_alpha.png          — ViTMatte refined alpha
  07_matte_vs_sam.png         — side-by-side: SAM hard edge vs ViTMatte soft edge, zoomed
  08_matte_composite.png      — final cutout with ViTMatte alpha on neutral bg
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).parent.parent / "backend"))

from carve.models import sam, vitmatte  # noqa: E402
from carve.utils.image import derive_trimap, distinct_color, load_image_rgb  # noqa: E402


def save(arr: np.ndarray, path: Path) -> None:
    if arr.dtype != np.uint8:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
    Image.fromarray(arr).save(path)
    print(f"  -> {path.name}  ({path.stat().st_size / 1024:.0f} KB)")


def label(arr: np.ndarray, text: str) -> np.ndarray:
    """Burn a small white-on-black label into the bottom-left of the image."""
    img = Image.fromarray(arr if arr.dtype == np.uint8 else arr.astype(np.uint8))
    draw = ImageDraw.Draw(img)
    pad = 12
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 28)
    except OSError:
        font = ImageFont.load_default()
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    draw.rectangle((pad, img.height - pad - th - 14, pad + tw + 14, img.height - pad), fill=(0, 0, 0, 220))
    draw.text((pad + 7, img.height - pad - th - 7), text, fill=(255, 255, 255), font=font)
    return np.array(img)


def downscale(arr: np.ndarray, max_w: int = 1280) -> np.ndarray:
    h, w = arr.shape[:2]
    if w <= max_w:
        return arr
    scale = max_w / w
    return cv2.resize(arr, (max_w, int(h * scale)), interpolation=cv2.INTER_AREA)


def overlay_masks_with_ids(plate: np.ndarray, masks: list, alpha: float = 0.55) -> np.ndarray:
    """Like overlay_masks but also draws id labels at each layer's centroid."""
    out = plate.astype(np.float32).copy()
    centroids: list[tuple[int, int, int]] = []
    for m in masks:
        color = np.array(distinct_color(m.id), dtype=np.float32)
        sel = m.mask.astype(bool)
        out[sel] = (1.0 - alpha) * out[sel] + alpha * color
        ys, xs = np.where(sel)
        if len(xs) > 0:
            cx, cy = int(xs.mean()), int(ys.mean())
            centroids.append((m.id, cx, cy))
    out = np.clip(out, 0, 255).astype(np.uint8)
    img = Image.fromarray(out)
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 26)
    except OSError:
        font = ImageFont.load_default()
    for lid, cx, cy in centroids:
        txt = str(lid)
        tb = draw.textbbox((0, 0), txt, font=font)
        tw = tb[2] - tb[0]
        th = tb[3] - tb[1]
        draw.ellipse((cx - 22, cy - 22, cx + 22, cy + 22), fill=(0, 0, 0, 220))
        draw.text((cx - tw / 2, cy - th / 2 - 4), txt, fill=(255, 255, 255), font=font)
    return np.array(img)


def cutout(plate: np.ndarray, mask: np.ndarray, darken: float = 0.15) -> np.ndarray:
    """Show plate where mask=1, dimmed elsewhere."""
    if mask.dtype == bool:
        a = mask.astype(np.float32)
    elif mask.dtype == np.float32:
        a = mask
    else:
        a = mask.astype(np.float32) / 255.0
    a = a[..., None]
    bg = (plate.astype(np.float32) * darken)
    return np.clip(plate.astype(np.float32) * a + bg * (1 - a), 0, 255).astype(np.uint8)


def grid(images: list[np.ndarray], cols: int = 3, gap: int = 8, bg: int = 16) -> np.ndarray:
    if not images:
        return np.zeros((10, 10, 3), dtype=np.uint8)
    h, w = images[0].shape[:2]
    rows = (len(images) + cols - 1) // cols
    out_h = rows * h + (rows + 1) * gap
    out_w = cols * w + (cols + 1) * gap
    out = np.full((out_h, out_w, 3), bg, dtype=np.uint8)
    for i, im in enumerate(images):
        r, c = divmod(i, cols)
        y = gap + r * (h + gap)
        x = gap + c * (w + gap)
        out[y : y + h, x : x + w] = im
    return out


def draw_point(plate: np.ndarray, x: float, y: float) -> np.ndarray:
    img = Image.fromarray(plate.copy())
    draw = ImageDraw.Draw(img)
    r = 22
    # outer white halo
    draw.ellipse((x - r - 6, y - r - 6, x + r + 6, y + r + 6), outline=(255, 255, 255), width=4)
    # green positive dot
    draw.ellipse((x - r, y - r, x + r, y + r), fill=(50, 220, 100))
    # crosshair
    draw.line((x - r * 1.5, y, x + r * 1.5, y), fill=(255, 255, 255), width=2)
    draw.line((x, y - r * 1.5, x, y + r * 1.5), fill=(255, 255, 255), width=2)
    return np.array(img)


def main(image_path: Path, out_dir: Path, prompt_x: float, prompt_y: float, edge: int = 15) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    img = load_image_rgb(image_path)
    h, w = img.shape[:2]
    print(f"plate {w}x{h}, prompt=({prompt_x:.0f},{prompt_y:.0f}), edge={edge}")

    # ----- 00 input
    print("[00] input")
    save(label(downscale(img), "input plate"), out_dir / "00_input.png")

    # ----- 01 auto overlay
    print("[01] SAM auto")
    t = time.time()
    masks = sam.run_auto(img, max_masks=15)
    print(f"     {len(masks)} masks in {time.time() - t:.2f}s")
    overlay = overlay_masks_with_ids(img, masks)
    save(label(downscale(overlay), f"SAM auto · {len(masks)} masks · {time.time() - t:.1f}s"), out_dir / "01_auto_overlay.png")

    # ----- 02 individual layers (top 6 by area, as cutouts)
    print("[02] auto layers grid")
    layer_thumbs = []
    for m in masks[:6]:
        cut = cutout(img, m.mask, darken=0.08)
        tile = label(downscale(cut, max_w=720), f"layer {m.id:02d} · area {m.area // 1000}k px")
        layer_thumbs.append(tile)
    save(grid(layer_thumbs, cols=3), out_dir / "02_auto_layers.png")

    # ----- 03 prompt marker
    print("[03] SAM prompt")
    marker = draw_point(img, prompt_x, prompt_y)
    save(label(downscale(marker), f"prompt = (+1) at ({prompt_x:.0f}, {prompt_y:.0f})"), out_dir / "03_prompt_marker.png")

    # ----- 04 SAM prompted mask
    t = time.time()
    res = sam.run_prompted(img, points=[(prompt_x, prompt_y)], point_labels=[1], multimask=True)
    dt = time.time() - t
    best = max(range(len(res["scores"])), key=lambda i: res["scores"][i])
    bestmask = res["masks"][best].astype(np.uint8) * 255
    print(f"     scores={[round(s,3) for s in res['scores']]}  best={best}  dt={dt:.2f}s")
    save(label(np.stack([downscale(bestmask)] * 3, axis=-1), f"SAM mask · score {res['scores'][best]:.3f} · {dt:.2f}s"), out_dir / "04_prompt_mask.png")
    save(label(downscale(cutout(img, res["masks"][best])), "SAM cutout (no matting)"), out_dir / "04_prompt_composite.png")

    # ----- 05/06/07 ViTMatte
    print("[05/06/07] ViTMatte")
    trimap = derive_trimap(res["masks"][best], edge_thickness=edge)
    save(label(np.stack([downscale(trimap)] * 3, axis=-1), f"derived trimap · edge {edge}px"), out_dir / "05_matte_trimap.png")

    t = time.time()
    alpha = vitmatte.run_matte(img, trimap)
    dt = time.time() - t
    print(f"     ViTMatte {dt:.2f}s, alpha mean={alpha.mean():.3f}")
    alpha_u8 = (alpha * 255).astype(np.uint8)
    save(label(np.stack([downscale(alpha_u8)] * 3, axis=-1), f"ViTMatte alpha · {dt:.2f}s"), out_dir / "06_matte_alpha.png")

    # ----- 07: zoom-in comparing SAM hard edge vs ViTMatte soft edge
    ys, xs = np.where(res["masks"][best])
    if len(xs) > 0:
        cx, cy = int(xs.mean()), int(ys.mean())
        # crop a 800x800 region near top of the subject for hair detail
        zh, zw = 600, 800
        # try to crop near the top of the bbox (head/hair area) since that's where matting matters
        ymin, ymax = int(ys.min()), int(ys.max())
        xmin, xmax = int(xs.min()), int(xs.max())
        zy = max(0, ymin - 40)
        zx = max(0, (xmin + xmax) // 2 - zw // 2)
        zy = min(zy, h - zh)
        zx = min(zx, w - zw)
        crop_img = img[zy : zy + zh, zx : zx + zw]
        crop_sam = res["masks"][best][zy : zy + zh, zx : zx + zw]
        crop_alpha = alpha[zy : zy + zh, zx : zx + zw]
        sam_cut = cutout(crop_img, crop_sam, darken=0.0)
        sam_cut = np.where(crop_sam[..., None], sam_cut, np.array([20, 20, 20], dtype=np.uint8))
        a3 = crop_alpha[..., None]
        vm_cut = (crop_img.astype(np.float32) * a3 + np.array([20, 20, 20], dtype=np.float32) * (1 - a3)).astype(np.uint8)
        sam_tile = label(sam_cut, "SAM hard mask")
        vm_tile = label(vm_cut, "ViTMatte soft alpha")
        save(grid([sam_tile, vm_tile], cols=2, gap=16, bg=10), out_dir / "07_matte_vs_sam.png")

    # ----- 08 final composite
    composite = cutout(img, alpha, darken=0.1)
    save(label(downscale(composite), "final ViTMatte composite"), out_dir / "08_matte_composite.png")
    print("done")


if __name__ == "__main__":
    image_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample_inputs/test_frame.jpg")
    out_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("sample_inputs/_qa")
    x = float(sys.argv[3]) if len(sys.argv) > 3 else 1900.0
    y = float(sys.argv[4]) if len(sys.argv) > 4 else 1200.0
    edge = int(sys.argv[5]) if len(sys.argv) > 5 else 15
    main(image_path, out_dir, x, y, edge)
