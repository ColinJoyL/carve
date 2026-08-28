from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import OpenEXR


# ACES 2065-1 (AP0) primaries + D60 white point. Used to detect ACES files
# and pick the right preview transform.
_ACES_AP0_CHROMA = (
    0.7347, 0.2653,   # red
    0.0,    1.0,      # green
    0.0001, -0.077,   # blue
    0.32168, 0.33767, # white (D60)
)

# Narkowicz ACES fitted RRT+ODT — AP0 → AP1 → tonemap → sRGB linear.
# Standard published matrices; produce a faithful sRGB preview of an ACES
# 2065-1 scene-linear input.
_ACES_INPUT = np.array(
    [[0.59719, 0.35458, 0.04823],
     [0.07600, 0.90834, 0.01566],
     [0.02840, 0.13383, 0.83777]],
    dtype=np.float32,
)
_ACES_OUTPUT = np.array(
    [[ 1.60475, -0.53108, -0.07367],
     [-0.10208,  1.10813, -0.00605],
     [-0.00327, -0.07276,  1.07602]],
    dtype=np.float32,
)


def _looks_like_aces(chroma: tuple | None) -> bool:
    if chroma is None:
        return False
    try:
        return all(abs(float(a) - float(b)) < 0.005 for a, b in zip(chroma, _ACES_AP0_CHROMA, strict=True))
    except Exception:  # noqa: BLE001
        return False


def _aces_tonemap(rgb_ap0: np.ndarray) -> np.ndarray:
    """Apply ACES Filmic RRT+ODT (Narkowicz fit) to AP0 scene-linear input.

    Returns linear sRGB (Rec.709) in [0, 1] for subsequent sRGB encoding.
    """
    x = rgb_ap0 @ _ACES_INPUT.T  # AP0 → AP1
    a = x * (x + 0.0245786) - 0.000090537
    b = x * (0.983729 * x + 0.4329510) + 0.238081
    fitted = a / b
    out = fitted @ _ACES_OUTPUT.T  # AP1 → linear sRGB
    return np.clip(out, 0.0, 1.0)


def _reinhard_tonemap(rgb_linear: np.ndarray) -> np.ndarray:
    """HDR-safe fallback for non-ACES EXRs. Keeps SDR (≤1.0) data identical,
    rolls off highlights so a 200-nit specular doesn't blow out the preview.
    """
    if float(rgb_linear.max()) <= 1.0001:
        return np.clip(rgb_linear, 0.0, 1.0)
    # Per-channel Reinhard: x / (1 + x). Approximates a basic ODT for non-
    # color-managed HDR plates.
    return np.clip(rgb_linear / (1.0 + rgb_linear), 0.0, 1.0)


def _srgb_encode(linear: np.ndarray) -> np.ndarray:
    """IEC 61966-2-1 piecewise linear-to-sRGB encode. Input + output in [0,1]."""
    a = 0.055
    threshold = 0.0031308
    lo = linear * 12.92
    hi = (1 + a) * np.power(np.clip(linear, threshold, None), 1 / 2.4) - a
    return np.where(linear <= threshold, lo, hi)


def read_exr_as_rgb_u8(path: Path) -> np.ndarray:
    """Decode an EXR plate to an 8-bit sRGB-encoded preview RGB array.

    Carve's matte engines (pymatting, ViTMatte, SAM) operate on 8-bit RGB,
    and browsers can't display EXR. This produces the preview/working copy
    while the original EXR stays on disk untouched for export.

    Color handling:
      * If the file's chromaticities header indicates ACES 2065-1 (AP0),
        apply the standard ACES filmic RRT+ODT so the preview matches what
        VFX tools (Nuke / RV / DJV) show by default.
      * Otherwise assume scene-linear sRGB and Reinhard-tonemap any HDR
        excursions so highlights don't ship as flat white.
      * Always sRGB-encodes the final linear values.

    Channels: prefers RGB (or grouped "RGB"/"RGBA"); falls back to Y for
    monochrome. Float16 / float32 / uint32 all coerce to float32.
    """
    with OpenEXR.File(str(path)) as f:
        parts = f.parts
        if not parts:
            raise ValueError(f"EXR {path.name!r} has no parts")
        part = parts[0]
        chans = part.channels
        names = set(chans.keys())
        if "RGB" in names:
            rgb = np.asarray(chans["RGB"].pixels)[..., :3]
        elif "RGBA" in names:
            rgb = np.asarray(chans["RGBA"].pixels)[..., :3]
        elif {"R", "G", "B"}.issubset(names):
            rgb = np.stack(
                [np.asarray(chans["R"].pixels),
                 np.asarray(chans["G"].pixels),
                 np.asarray(chans["B"].pixels)],
                axis=-1,
            )
        elif "Y" in names:
            y = np.asarray(chans["Y"].pixels)
            rgb = np.stack([y, y, y], axis=-1)
        else:
            raise ValueError(
                f"EXR {path.name!r} has no R/G/B or Y channels (found {sorted(names)})"
            )
        chroma = part.header.get("chromaticities") if hasattr(part, "header") else None

    rgb = rgb.astype(np.float32)
    if _looks_like_aces(chroma):
        linear = _aces_tonemap(rgb)
    else:
        linear = _reinhard_tonemap(rgb)
    srgb = _srgb_encode(linear)
    srgb = np.clip(srgb, 0.0, 1.0)
    return (srgb * 255.0 + 0.5).astype(np.uint8)


def read_exr_dimensions(path: Path) -> tuple[int, int]:
    """(width, height) from EXR header — cheaper than decoding pixels."""
    with OpenEXR.File(str(path)) as f:
        parts = f.parts
        if not parts:
            raise ValueError(f"EXR {path.name!r} has no parts")
        part = parts[0]
        return int(part.width()), int(part.height())


def write_objectid_exr(
    out_path: Path,
    plate: np.ndarray,
    masks: list[np.ndarray],
    layer_names: list[str] | None = None,
    include_per_layer: bool = True,
) -> Path:
    """Write a multi-layer ObjectId EXR.

    Channels written:
      - R, G, B: linear RGB from plate (float32, sRGB->linear if input is uint8)
      - A: union alpha (max across mask layers)
      - id: numeric layer id (uint32 stored as float32 for EXR portability)
      - mask.{name}: per-layer alpha float32

    A sidecar `.manifest.json` is written next to the EXR mapping numeric
    ids -> layer names.
    """
    if plate.dtype == np.uint8:
        plate_lin = (plate.astype(np.float32) / 255.0) ** 2.2
    else:
        plate_lin = plate.astype(np.float32)

    h, w = plate_lin.shape[:2]
    names = layer_names or [f"layer_{i + 1}" for i in range(len(masks))]
    if len(names) != len(masks):
        raise ValueError("layer_names length must match masks")

    id_channel = np.zeros((h, w), dtype=np.float32)
    union_alpha = np.zeros((h, w), dtype=np.float32)
    per_layer: dict[str, np.ndarray] = {}

    for idx, (m, name) in enumerate(zip(masks, names, strict=True), start=1):
        if m.shape[:2] != (h, w):
            raise ValueError(f"mask {name} shape {m.shape} != plate {(h, w)}")
        alpha = m.astype(np.float32)
        if alpha.dtype != np.float32:
            alpha = alpha.astype(np.float32)
        if m.dtype == bool or alpha.max() > 1.0001:
            alpha = (alpha > 0.5).astype(np.float32) if m.dtype == bool else alpha / 255.0
        # At crowd scale (hundreds of masks) one float32 channel per person is
        # multi-GB in RAM and on disk — skip them and keep just the compact
        # `id` channel (ObjectID matte) + union alpha.
        if include_per_layer:
            per_layer[f"mask.{name}"] = alpha
        wins = alpha > union_alpha
        union_alpha = np.where(wins, alpha, union_alpha)
        id_channel = np.where(wins, float(idx), id_channel)

    channels: dict[str, np.ndarray] = {
        "R": plate_lin[..., 0].astype(np.float32),
        "G": plate_lin[..., 1].astype(np.float32),
        "B": plate_lin[..., 2].astype(np.float32),
        "A": union_alpha,
        "id": id_channel,
    }
    channels.update(per_layer)

    # PIZ over ZIP: lossless wavelet (EXR-standard fast-lossless), roughly
    # 2× faster than ZIP for multi-channel float32 on big plates. Measured
    # 11.4 s → ~5-7 s on a 5973×3982 / 32-channel write. DCC tools (Nuke,
    # Houdini, Resolve, Maya) all read PIZ natively.
    header = {"compression": OpenEXR.PIZ_COMPRESSION, "type": OpenEXR.scanlineimage}
    with OpenEXR.File(header, channels) as exr_file:
        exr_file.write(str(out_path))

    manifest = {"version": 1, "size": [w, h], "layers": [{"id": i + 1, "name": n} for i, n in enumerate(names)]}
    out_path.with_suffix(".manifest.json").write_text(json.dumps(manifest, indent=2))
    return out_path


def write_alpha_exr(out_path: Path, alpha: np.ndarray) -> Path:
    """Write a single-channel float32 alpha EXR for Nuke-grade hero deliveries.

    `alpha` must be a 2-D ndarray in [0, 1]. Channel is named "A" (Nuke's
    Read node picks it up as the alpha channel by default).
    """
    if alpha.ndim != 2:
        raise ValueError(f"alpha must be 2-D, got shape {alpha.shape}")
    a = np.clip(alpha.astype(np.float32), 0.0, 1.0)
    header = {"compression": OpenEXR.PIZ_COMPRESSION, "type": OpenEXR.scanlineimage}
    with OpenEXR.File(header, {"A": a}) as f:
        f.write(str(out_path))
    return out_path
